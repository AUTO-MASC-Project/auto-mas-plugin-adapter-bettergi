import { execFile, spawn } from 'node:child_process'
import { cp, mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { randomBytes } from 'node:crypto'
import { applyEdits, modify, parse } from 'jsonc-parser'
import type { Adapter, Script } from '@auto-mas/plugin-sdk/server/execution'
import type { RunOptions } from '@auto-mas/plugin-sdk/server/run-lifecycle'
import type { Input } from '@auto-mas/plugin-sdk/server/ui'
import { textList } from '@auto-mas/plugin-sdk/server/adapters'
import { optionalText, requiredText, runObservedProcess } from '../../shared/game-plugins/native.ts'
import {
  accountCredentials, accountServer, hasSwitchAccount, ensureSwitchSubscription, overrideFieldKey, rebuildRepositoryIfCheckoutFailed,
  recordSwitchCheckout, scrubSwitchGroup, switchGroupName, switchSettings, writeSwitchGroup,
} from './bettergi-account.ts'
import {
  applyTeams, baseTask, builtinStrategy, combatProject, combatSteps, combatTasks, executionGroup, executionScript, normalizeStrategies,
  parsePlan, parseTeams, resolveStrategyPath, strategyExists,
} from './bettergi-plan.ts'
import { RunReport } from './bettergi-report.ts'
import { readBetterGiQueue, settings as oneDragonSettings, validSetting } from './bettergi-queue.ts'

const gameProcesses = ['YuanShen', 'GenshinImpact']
const switchTimeoutMs = 600_000
const hardFailure = /\[FTL\]|任务启动失败/u
const groupFailure = /执行配置组任务时失败|任务启动失败|\[FTL\]|MAS_PLAN_FAIL/u
const stale = 6 * 3600_000

export type DragonLaunch = (config: Input, account: Input) => Promise<{ command: string; cwd: string; args: string[]; logs: { directory: string; filenames: RegExp; success: RegExp; failure?: RegExp } }>

function powershell(script: string, env: Record<string, string>, signal: AbortSignal) {
  return new Promise<string>((resolve, reject) => execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    env: { ...process.env, ...env }, windowsHide: true, signal, timeout: 15_000,
  }, (error, stdout) => error ? reject(error) : resolve(stdout)))
}

/** BetterGI is single-instance: a new launch with arguments is swallowed by a running one, so stale instances must go first. */
async function stopBetterGi(command: string, signal: AbortSignal) {
  const script = [
    '$ErrorActionPreference = "SilentlyContinue"',
    '$name = [System.IO.Path]::GetFileNameWithoutExtension($env:MAS_PROGRAM)',
    'Get-Process | Where-Object { $_.ProcessName -eq $name -and (!$_.Path -or $_.Path -eq $env:MAS_PROGRAM) } | Stop-Process -Force',
    'Start-Sleep -Milliseconds 800',
    'Get-Process | Where-Object { $_.ProcessName -eq $name -and (!$_.Path -or $_.Path -eq $env:MAS_PROGRAM) } | Select-Object -ExpandProperty Id',
  ].join('\n')
  if ((await powershell(script, { MAS_PROGRAM: command }, signal)).trim()) {
    throw new Error(`无法结束正在运行的 ${basename(command)}。BetterGI 是单实例，旧实例会吞掉新的启动参数；请手动关闭它（或用管理员身份运行本程序）后重试`)
  }
}

async function runningGamePaths(signal: AbortSignal) {
  const names = gameProcesses.map(name => `'${name}'`).join(',')
  const out = await powershell(`Get-Process -Name ${names} -ErrorAction SilentlyContinue | ForEach-Object { $_.Path }`, {}, signal)
  return out.split(/\r?\n/u).map(line => line.trim()).filter(Boolean)
}

const samePath = (a: string, b: string) => a.replaceAll('/', '\\').toLowerCase() === b.replaceAll('/', '\\').toLowerCase()

async function closeGame(signal: AbortSignal) {
  const names = gameProcesses.map(name => `'${name}'`).join(',')
  await powershell(`Get-Process -Name ${names} -ErrorAction SilentlyContinue | Stop-Process -Force`, {}, signal)
}

/** Starts the account's own client when the account has one. BetterGI attaches to a running game. */
async function ensureGame(path: string, log: (line: string) => void, signal: AbortSignal) {
  const running = await runningGamePaths(signal)
  if (running.some(item => samePath(item, path))) { log('原神已在运行，跳过启动游戏'); return }
  if (running.length) { log('运行中的原神客户端与该账号配置不一致，正在关闭'); await closeGame(signal); await new Promise(resolve => setTimeout(resolve, 1500)) }
  log(`正在启动原神：${basename(path)}`)
  const child = spawn(path, [], { detached: true, stdio: 'ignore', shell: false, cwd: join(path, '..') })
  await new Promise<void>((resolve, reject) => { child.once('spawn', resolve); child.once('error', reject) })
  child.unref()
  await new Promise(resolve => setTimeout(resolve, 3000))
}

const exists = (path: string) => stat(path).then(() => true, () => false)

/** Patches leaves of BetterGI's global config for one run and returns a function that puts back only what we still own. */
async function patchGlobalConfig(root: string, leaves: [string[], unknown][]) {
  const path = join(root, 'User', 'config.json')
  const raw = await readFile(path, 'utf8').catch(error => { if (error.code === 'ENOENT') return undefined; throw error })
  if (raw === undefined || !leaves.length) return async () => {}
  const bom = raw.startsWith('﻿') ? '﻿' : ''
  let text = raw.slice(bom.length)
  const read = (source: string, keys: string[]) => keys.reduce<any>((node, key) => node && typeof node === 'object' ? node[key] : undefined, parse(source))
  const write = (keys: string[], value: unknown) => { text = applyEdits(text, modify(text, keys, value, { formattingOptions: { insertSpaces: true, tabSize: 2 } })) }
  const before = leaves.map(([keys]) => ({ keys, existed: read(text, keys) !== undefined, value: read(text, keys) }))
  for (const [keys, value] of leaves) write(keys, value)
  await writeFile(path, bom + text, 'utf8')
  return async () => {
    const current = (await readFile(path, 'utf8').catch(() => undefined))?.slice(bom.length)
    if (current === undefined) return
    text = current
    let changed = false
    for (const [index, [keys, value]] of leaves.entries()) {
      if (JSON.stringify(read(text, keys)) !== JSON.stringify(value)) continue
      write(keys, before[index].existed ? before[index].value : undefined)
      changed = true
    }
    if (changed) await writeFile(path, bom + text, 'utf8')
  }
}

function overrides(account: Input) {
  const out: Input = {}
  for (const [key, field] of Object.entries(oneDragonSettings)) {
    const raw = account[overrideFieldKey(key)]
    if (raw === undefined || raw === null || raw === '') continue
    const value = field.kind === 'boolean' ? (raw === true || raw === 'true' ? true : raw === false || raw === 'false' ? false : undefined)
      : field.kind === 'number' ? Number(raw) : String(raw)
    if (value === undefined || !validSetting(field, value)) throw new Error(`账号覆盖项“${field.label}”无效`)
    out[key] = value
  }
  return out
}

/** Writes a per-run copy of the chosen profile with the account's overrides, so the shared profile is never touched. */
async function materializeProfile(root: string, base: string, account: Input, excluded: ReadonlySet<string>, log: (line: string) => void) {
  const directory = join(root, 'User', 'OneDragon')
  for (const file of await readdir(directory).catch(() => [] as string[])) {
    if (!/^MAS临时-[0-9a-f]{8}\.json$/u.test(file)) continue
    const age = Date.now() - (await stat(join(directory, file))).mtimeMs
    if (age > stale) await rm(join(directory, file), { force: true })
  }
  const source = await readFile(join(directory, `${base}.json`), 'utf8')
  const bom = source.startsWith('﻿') ? '﻿' : ''
  let text = source.slice(bom.length)
  const set = (path: (string | number)[], value: unknown) => { text = applyEdits(text, modify(text, path, value, { formattingOptions: { insertSpaces: true, tabSize: 2 } })) }
  const name = `MAS临时-${randomBytes(4).toString('hex')}`
  set(['Name'], name)
  const document = parse(text) as Input
  const definitions = document.TaskDefinitions && typeof document.TaskDefinitions === 'object' ? document.TaskDefinitions as Record<string, unknown> : {}
  const enabled = (document.TaskEnabledList ?? {}) as Record<string, unknown>
  for (const id of Object.keys(enabled)) {
    const taskName = typeof definitions[id] === 'string' ? definitions[id] as string : id
    if (excluded.has(taskName) && enabled[id] !== false) set(['TaskEnabledList', id], false)
  }
  const values = overrides(account)
  for (const [key, value] of Object.entries(values)) set([key], value)
  if (typeof values.PartyName === 'string' && values.PartyName && values.AutoBossTeamName === undefined) set(['AutoBossTeamName'], values.PartyName)
  const weekly = parse(text) as Input
  for (const [table, key, value] of [['weeklyDomain', 'partyName', values.PartyName], ['weeklyLeyLine', 'team', values.PartyName],
    ['weeklyDomain', 'strategy', values.AutoBossStrategyName], ['weeklyLeyLine', 'strategy', values.AutoBossStrategyName]] as const) {
    const row = (weekly[table] as Input | undefined)?.default
    if (value && row && typeof row === 'object') set([table, 'default', key], value)
  }
  const file = join(directory, `${name}.json`)
  await writeFile(file, bom + text, 'utf8')
  const queue = readBetterGiQueue(bom + text, `${name}.json`)
  const taskNames = queue.tasks.filter(task => task.enabled).map(task => task.name)
  if (excluded.size) log(`本账号一条龙已排除：${[...excluded].join('、')}`)
  return { name, taskNames, remove: () => rm(file, { force: true }) }
}

async function installExecutionLayer(root: string, steps: ReturnType<typeof combatSteps>, strategyPath: string) {
  const scriptDirectory = join(root, 'User', 'JsScript', executionScript)
  await mkdir(join(root, 'User', 'JsScript'), { recursive: true })
  await cp(new URL('../../resources/MASOneDragon/', import.meta.url), scriptDirectory, { recursive: true, force: true })
  const { template, project } = await combatProject(steps, strategyPath)
  const file = join(root, 'User', 'ScriptGroup', `${executionGroup}.json`)
  await mkdir(join(root, 'User', 'ScriptGroup'), { recursive: true })
  await writeFile(file, JSON.stringify({ ...template, projects: [project] }, null, 2), 'utf8')
  return () => rm(file, { force: true })
}

export function betterGiRunner(dragon: DragonLaunch): Adapter {
  return async (script: Script, options: RunOptions) => {
    const config = script.adapterConfig as Input ?? {}
    const account = script.accountConfig as Input ?? {}
    const command = requiredText(config, 'command', 'BetterGI.exe')
    const root = requiredText(config, 'installRoot', 'BetterGI 安装目录')
    const secrets: string[] = []
    const redact = (line: string) => secrets.reduce((text, secret) => text.split(secret).join('***'), line)
    const log = (line: string) => options.log(redact(line))
    const run: RunOptions = { ...options, log }
    const report = new RunReport({ emit: event => options.task?.(event), notice: notice => options.notice?.(notice) })
    const cleanups: (() => Promise<unknown>)[] = []
    let outcome: 'success' | 'error' | 'cancelled' = 'success'
    let extra: string | undefined

    async function phase(args: string[], logs: { success: RegExp; failure?: RegExp }, signal = options.signal) {
      const processScript = { ...script, command, args, cwd: root, env: { ...script.env } }
      let success = false
      let failure: string | undefined
      await runObservedProcess(processScript, { ...run, signal }, { directory: join(root, 'log'), filenames: /^better-genshin-impact\d{8}\.log$/u }, {
        consume(line, source) {
          if (source !== 'file') return
          report.line(line)
          if (logs.success.test(line)) success = true
          if (logs.failure?.test(line)) failure = line.slice(0, 400)
        },
        get complete() { return success },
        finish(processError) {
          if (failure) throw new Error(failure)
          if (processError) throw processError
          if (!success) throw new Error('上游日志未报告完成，请查看上游配置与本次运行日志')
        },
      }, true)
    }

    try {
      options.signal.throwIfAborted()
      const gamePath = optionalText(account, 'gamePath')
      const credentials = hasSwitchAccount(account) ? await accountCredentials(account) : undefined
      if (credentials) secrets.push(...[credentials.gameAccount, credentials.gamePassword].filter(value => value.length >= 3))

      // Account switch through BetterGI's own script. The MAS-side OCR switch of the original is not available.
      if (credentials?.gameAccount) {
        report.setPhase('switch')
        report.action('switch-account', '切换账号', 'started')
        try {
          let present = await ensureSwitchSubscription(root, false)
          if (!present) present = await ensureSwitchSubscription(root, true)
          await stopBetterGi(command, options.signal)
          if (!present && await rebuildRepositoryIfCheckoutFailed(root, script.id)) log('切换账号脚本上一轮仍未检出，已清理本地脚本仓库，由 BetterGI 启动时重建')
          await writeSwitchGroup(root, switchSettings(credentials.gameAccount, credentials.gamePassword, accountServer(account), optionalText(account, 'uid')))
          if (gamePath) await ensureGame(gamePath, log, options.signal)
          const timeout = AbortSignal.timeout(switchTimeoutMs)
          try {
            await phase(['--startGroups', switchGroupName], { success: new RegExp(`配置组 "${switchGroupName}" 执行结束`, 'u'), failure: /执行配置组任务时失败|任务启动失败|\[FTL\]/u },
              AbortSignal.any([options.signal, timeout]))
          } catch (error) {
            if (timeout.aborted && !options.signal.aborted) throw new Error('切换账号超时')
            throw error
          } finally {
            await stopBetterGi(command, new AbortController().signal).catch(() => undefined)
            await scrubSwitchGroup(root).catch(() => undefined)
            await recordSwitchCheckout(root, script.id).catch(() => undefined)
          }
          report.action('switch-account', '切换账号', 'completed')
        } catch (error) {
          report.action('switch-account', '切换账号', 'failed', error instanceof Error ? error.message : String(error))
          throw new Error(`切换账号失败，已中止任务：${error instanceof Error ? error.message : error}`, { cause: error })
        }
      } else if (gamePath) await ensureGame(gamePath, log, options.signal)

      const groups = textList(account.groups)
      const useProfile = !groups.length
      const profile = optionalText(account, 'profile') || optionalText(config, 'profile')

      // Execution layer: the four combat tasks run in their own BetterGI process, driven by the plan.
      const plan = parsePlan(account.plan)
      const layer = useProfile && account.useExecutionLayer !== false && plan.length > 0
      let disabled: string[] = []
      try { const list = account.disabledTasks; disabled = typeof list === 'string' ? JSON.parse(list || '[]') : Array.isArray(list) ? list : [] } catch { disabled = [] }
      const excluded = new Set<string>(disabled)
      if (layer) for (const step of plan) { const base = baseTask(step.name); if (base) excluded.add(base) }
      // A step the user switched off in the plan must not come back through the profile.
      const strategy = optionalText(account, 'autoBossStrategyName')
      const leaves: [string[], unknown][] = []
      if (account.dropStatistics !== false) leaves.push([['autoDomainConfig', 'rewardRecognitionEnabled'], true])
      const party = optionalText(account, 'partyName')
      if (party) leaves.push([['autoLeyLineOutcropConfig', 'Team'], party], [['autoStygianOnslaughtConfig', 'fightTeamName'], party])
      if (strategy && await strategyExists(root, strategy)) {
        for (const keys of [['autoFightConfig', 'strategyName'], ['autoLeyLineOutcropConfig', 'fightConfig', 'strategyName'], ['autoStygianOnslaughtConfig', 'strategyName'], ['autoBossConfig', 'strategyName']]) leaves.push([keys, strategy])
      } else if (strategy) log(`战斗策略“${strategy}”在 BetterGI 的 User/AutoFight 中不可用，已忽略`)
      cleanups.push(await patchGlobalConfig(root, leaves))

      if (layer) {
        const steps = combatSteps(plan, disabled)
        if (account.useTeams === true) {
          const matched = applyTeams(steps, parseTeams(account.teams))
          if (matched) log(`队伍配置表已为 ${matched} 个战斗步骤选定队伍`)
        }
        if (steps.length) {
          const invalid = await normalizeStrategies(root, steps, strategy)
          if (invalid.length) log(`以下战斗策略不可用，已改用通用策略：${invalid.join('、')}`)
          const strategyPath = strategy && strategy !== builtinStrategy ? await resolveStrategyPath(root, strategy) ?? '' : ''
          cleanups.push(await installExecutionLayer(root, steps, strategyPath))
          report.setPhase('execution')
          report.action('execution-layer', '战斗执行层', 'started')
          await stopBetterGi(command, options.signal)
          try {
            await phase(['--startGroups', executionGroup], { success: new RegExp(`配置组 "${executionGroup}" 执行结束`, 'u'), failure: groupFailure })
            const missing = [...report.hints.keys()].some(key => key.startsWith('missing:'))
            report.action('execution-layer', '战斗执行层', missing ? 'failed' : 'completed', missing ? '有任务因必填配置缺失未执行' : undefined)
            if (missing) extra = '战斗执行层有任务未执行'
          } catch (error) {
            options.signal.throwIfAborted()
            const message = error instanceof Error ? error.message : String(error)
            report.action('execution-layer', '战斗执行层', 'failed', message)
            extra = `战斗执行层失败：${message}`
            log(`${extra}，继续执行一条龙日常`)
          } finally { await stopBetterGi(command, new AbortController().signal).catch(() => undefined) }
        }
      }

      report.setPhase('dragon')
      let launchAccount = account
      let tasks: string[] | undefined
      if (useProfile) {
        if (!profile) throw new Error('请填写一条龙配置名称')
        if (excluded.size || Object.keys(overrides(account)).length) {
          const temporary = await materializeProfile(root, profile, account, excluded, log)
          cleanups.push(temporary.remove)
          launchAccount = { ...account, profile: temporary.name }
          tasks = temporary.taskNames
        }
      }
      if (tasks && !tasks.length) {
        log('一条龙没有启用的任务，已跳过启动 BetterGI')
      } else {
        const launch = await dragon(config, launchAccount)
        if (tasks) report.setTaskNames(tasks)
        await stopBetterGi(command, options.signal)
        await phase(launch.args, { success: launch.logs.success, failure: launch.logs.failure ?? hardFailure })
      }
    } catch (error) {
      outcome = options.signal.aborted ? 'cancelled' : 'error'
      throw error
    } finally {
      const quiet = new AbortController().signal
      await stopBetterGi(command, quiet).catch(() => undefined)
      for (const cleanup of cleanups.reverse()) await cleanup().catch(() => undefined)
      if (config.closeGame !== false) await closeGame(quiet).catch(() => undefined)
      try {
        const result = report.result(outcome, extra)
        if (result) options.result?.(result)
      } catch { /* an invalid report must not mask the run result */ }
    }
  }
}

export { combatTasks, exists }
