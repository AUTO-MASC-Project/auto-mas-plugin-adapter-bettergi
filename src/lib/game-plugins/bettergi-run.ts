import { execFile } from 'node:child_process'
import { cp, mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { basename, join, win32 } from 'node:path'
import { randomBytes } from 'node:crypto'
import { applyEdits, modify, parse } from 'jsonc-parser'
import type { Adapter, Script } from '@auto-mas/plugin-sdk/server/execution'
import type { ManagedFiles } from '@auto-mas/plugin-sdk/server/adapters'
import { NonRetryableError, type RunOptions, type TargetRunOptions } from '@auto-mas/plugin-sdk/server/run-lifecycle'
import type { TargetPlan } from '@auto-mas/plugin-sdk/server/environment'
import type { Input } from '@auto-mas/plugin-sdk/server/ui'
import { inheritsTemplate, textList } from '@auto-mas/plugin-sdk/server/adapters'
import { optionalText, runObservedProcess, windowsOnly } from '@auto-mas/plugin-sdk/server/native-program'
import {
  accountCredentials, accountServer, ensureSwitchSubscription, overrideFieldKey, rebuildRepositoryIfCheckoutFailed,
  recordSwitchCheckout, scrubSwitchGroup, switchGroupName, switchSettings, writeSwitchGroup,
} from './bettergi-account.ts'
import {
  applyTeams, baseTask, builtinStrategy, combatProject, combatSteps, combatTasks, executionGroup, executionScript, normalizeStrategies,
  parsePlan, parseTeams, resolveStrategyPath, strategyExists, usesWeeklyTables,
} from './bettergi-plan.ts'
import { betterGiProgram } from './bettergi-program.ts'
import { RunReport } from './bettergi-report.ts'
import { readBetterGiQueue, settings as oneDragonSettings, validSetting } from './bettergi-queue.ts'

const gameProcesses = ['YuanShen', 'GenshinImpact']
const switchTimeoutMs = 600_000
const hardFailure = /\[FTL\]|任务启动失败/u
const groupFailure = /执行配置组任务时失败|任务启动失败|\[FTL\]|MAS_PLAN_FAIL/u
const stale = 6 * 3600_000
const oneDragonDays = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday']

export type DragonLaunch = (config: Input, account: Input) => Promise<{ command: string; cwd: string; args: string[]; logs: { directory: string; filenames: RegExp; success: RegExp; failure?: RegExp } }>

async function powershell(script: string, env: Record<string, string>, signal: AbortSignal) {
  const unavailable = windowsOnly()
  if (unavailable) throw new Error(unavailable)
  return new Promise<string>((resolve, reject) => execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    env: { ...process.env, ...env }, windowsHide: true, signal, timeout: 15_000,
  }, (error, stdout) => error ? reject(error) : resolve(stdout)))
}

/**
 * Windows only: other systems have neither these sessions nor the desktop session.
 * Separates the processes of the run's own session ($session) from those of the other one: the main desktop or the desktop session.
 */
const sessions = [
  '$ErrorActionPreference = "SilentlyContinue"',
  "Add-Type -Namespace Mas -Name Session -MemberDefinition '[DllImport(\"wtsapi32.dll\")] public static extern bool WTSGetChildSessionId(out uint id);'",
  '$child = [uint32]::MaxValue',
  'if (![Mas.Session]::WTSGetChildSessionId([ref]$child)) { $child = [uint32]::MaxValue }',
  '$own = (Get-Process -Id $PID).SessionId',
  '$session, $other = if ($env:MAS_DESKTOP) { $child, $own } else { $own, $child }',
]
const place = (desktop: boolean) => ({ MAS_DESKTOP: desktop ? '1' : '' })

/** Both sessions share one BetterGI folder, so its configuration may only change while the other session does not run it. */
async function checkSessions(command: string, desktop: boolean, signal: AbortSignal) {
  const script = [
    ...sessions,
    '$name = [System.IO.Path]::GetFileNameWithoutExtension($env:MAS_PROGRAM)',
    '$busy = @(Get-Process -Name $name | Where-Object { $_.SessionId -eq $other -and (!$_.Path -or $_.Path -eq $env:MAS_PROGRAM) }).Count',
    '$file = (Get-Item -LiteralPath $env:MAS_PROGRAM).VersionInfo',
    '$admin = [Security.Principal.WindowsPrincipal]::new([Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)',
    '"$busy $([int]$file.FileMajorPart) $([int]$file.FileMinorPart) $([int]$admin)"',
    'exit 0',
  ].join('\n')
  const [busy, major, minor, admin] = (await powershell(script, { MAS_PROGRAM: win32.normalize(command), ...place(desktop) }, signal)).trim().split(' ').map(Number)
  if (busy) {
    throw new NonRetryableError(desktop ? '主桌面正在运行同一个 BetterGI。两边共用一份配置，请先关闭主桌面的 BetterGI'
      : '桌面分身中正在运行同一个 BetterGI。两边共用一份配置，请先关闭分身中的 BetterGI')
  }
  if (!desktop) return
  // An older version takes the instance argument for a config group name. A file without version information is let through.
  if (major === 0 && minor > 0 && minor < 63) throw new NonRetryableError(`在桌面分身中运行需要 BetterGI 0.63 以上，当前为 ${major}.${minor}，请先更新 BetterGI`)
  // BetterGI restarts itself with administrator rights, which loses the process this run follows.
  if (admin !== 1) throw new NonRetryableError('在桌面分身中运行 BetterGI 需要以管理员身份运行 AUTO-MASC')
}

/** Changes a crashed run left in a BetterGI folder may only be undone while no BetterGI from that folder is running. */
export async function betterGiIdle(files: string[]): Promise<true | string> {
  // BetterGI only runs on Windows, so elsewhere nothing can hold the files.
  if (process.platform !== 'win32') return true
  const script = "Get-Process -Name BetterGI -ErrorAction SilentlyContinue | ForEach-Object { $_.Path }"
  const paths = (await powershell(script, {}, AbortSignal.timeout(15_000)).catch(() => '')).split(/\r?\n/u).map(line => line.trim()).filter(Boolean)
  const folders = paths.map(path => path.slice(0, path.lastIndexOf('\\') + 1).toLowerCase())
  return files.some(file => folders.some(folder => file.toLowerCase().startsWith(folder))) ? '请先关闭正在运行的 BetterGI，再还原上次中断运行改动的配置' : true
}

/** BetterGI is single-instance: a new launch with arguments is swallowed by a running one, so stale instances must go first. */
async function stopBetterGi(command: string, desktop: boolean, signal: AbortSignal) {
  const script = [
    ...sessions,
    '$name = [System.IO.Path]::GetFileNameWithoutExtension($env:MAS_PROGRAM)',
    'Get-Process | Where-Object { $_.ProcessName -eq $name -and $_.SessionId -eq $session -and (!$_.Path -or $_.Path -eq $env:MAS_PROGRAM) } | Stop-Process -Force',
    'Start-Sleep -Milliseconds 800',
    'Get-Process | Where-Object { $_.ProcessName -eq $name -and $_.SessionId -eq $session -and (!$_.Path -or $_.Path -eq $env:MAS_PROGRAM) } | Select-Object -ExpandProperty Id',
  ].join('\n')
  if ((await powershell(script, { MAS_PROGRAM: command, ...place(desktop) }, signal)).trim()) {
    throw new Error(`无法结束正在运行的 ${basename(command)}。BetterGI 是单实例，旧实例会吞掉新的启动参数；请手动关闭它（或用管理员身份运行本程序）后重试`)
  }
}

async function closeGames(desktop: boolean, signal: AbortSignal) {
  await powershell([
    ...sessions,
    `Get-Process -Name ${gameProcesses.map(name => `'${name}'`).join(',')} | Where-Object { $_.SessionId -eq $session } | Stop-Process -Force`,
    'exit 0',
  ].join('\n'), place(desktop), signal)
}

/** The desktop session is 1920x1080, where a window with a title bar does not fit. The game profile's own size is kept. */
export function desktopGameArgs(args: string[]) {
  const has = (name: RegExp) => args.some(arg => name.test(arg))
  return [...args, ...has(/^-popupwindow$/iu) ? [] : ['-popupwindow'],
    ...has(/^-screen-(?:width|height)(?:[\s=]|$)/iu) ? [] : ['-screen-width', '1920', '-screen-height', '1080']]
}

/** Before the host launches the selected client, other Genshin clients in the same session must go: BetterGI attaches to whichever one is running. */
export async function closeOtherGames(plan: TargetPlan, options: TargetRunOptions) {
  const target = plan.game?.windowExecutable ?? plan.game?.command
  if (!target) return
  const desktop = (options as { executionTarget?: string }).executionTarget === 'desktop-session'
  const prepared = desktop ? { args: desktopGameArgs(textList(plan.game?.args)) } : undefined
  // A bare file name matches by image name, like the host does.
  const script = [
    ...sessions,
    '$target = $env:MAS_GAME.Replace("/", "\\")',
    '$bare = -not $target.Contains("\\")',
    `$others = Get-Process -Name ${gameProcesses.map(name => `'${name}'`).join(',')} | Where-Object { $_.SessionId -eq $session } | Where-Object {`,
    '  if ($bare) { ($_.ProcessName + ".exe") -ne $target } else { !$_.Path -or $_.Path -ne $target } }',
    'if ($others) { $others | Stop-Process -Force; "closed" }',
    'exit 0',
  ].join('\n')
  if (!(await powershell(script, { MAS_GAME: target, ...place(desktop) }, options.signal)).trim()) return prepared
  options.log('运行中的原神客户端与所选游戏配置不一致，已关闭')
  await new Promise(resolve => setTimeout(resolve, 1500))
  return prepared
}

const exists = (path: string) => stat(path).then(() => true, () => false)
const optionalStepText = (value: unknown) => typeof value === 'string' ? value.trim() : ''

function overrides(account: Input) {
  const out: Input = {}
  for (const [key, field] of Object.entries(oneDragonSettings)) {
    const raw = account[overrideFieldKey(key)]
    if (inheritsTemplate(raw)) continue
    const value = field.kind === 'boolean' ? (raw === true || raw === 'true' ? true : raw === false || raw === 'false' ? false : undefined)
      : field.kind === 'number' ? Number(raw) : String(raw)
    if (value === undefined || !validSetting(field, value)) throw new Error(`账号覆盖项“${field.label}”无效`)
    out[key] = value
  }
  return out
}

/** Labels of the filled account fields that only land in a one-dragon profile, which a config group run does not read. */
function profileOnlyOverrides(account: Input, disabled: readonly string[]) {
  const labels = Object.entries(oneDragonSettings).filter(([key]) => key !== 'PartyName' && key !== 'AutoBossStrategyName'
    && !inheritsTemplate(account[overrideFieldKey(key)])).map(([, field]) => field.label)
  if (disabled.length) labels.push('本账号跳过的内置任务')
  return labels
}

/** Writes a per-run copy of the chosen profile with the account's overrides, so the shared profile is never touched. */
async function materializeProfile(root: string, base: string, account: Input, excluded: ReadonlySet<string>, log: (line: string) => void, session: ManagedFiles) {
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
  // Run control, not an override (docs/contracts/isolation.md §7.1 rule 6), so it is written whatever the account says:
  // MASC plans decide the day (docs/contracts/plans.md §2.1 rule 5): BetterGI's own weekly domain table is off, ley line
  // outcrops run every day (all LeyLineRun* off), and the day's type and region come from the global config the run writes.
  set(['WeeklyDomainEnabled'], false)
  for (const day of oneDragonDays) {
    set([`LeyLineRun${day}`], false)
    set([`LeyLine${day}Type`], '')
    set([`LeyLine${day}Country`], '')
  }
  const file = join(directory, `${name}.json`)
  await session.track(file)
  await writeFile(file, bom + text, 'utf8')
  const queue = readBetterGiQueue(bom + text, `${name}.json`)
  const taskNames = queue.tasks.filter(task => task.enabled).map(task => task.name)
  if (excluded.size) log(`本账号一条龙已排除：${[...excluded].join('、')}`)
  return { name, taskNames }
}

async function installExecutionLayer(root: string, steps: ReturnType<typeof combatSteps>, strategyPath: string, session: ManagedFiles) {
  const scriptDirectory = join(root, 'User', 'JsScript', executionScript)
  await mkdir(join(root, 'User', 'JsScript'), { recursive: true })
  await cp(new URL('../../resources/MASOneDragon/', import.meta.url), scriptDirectory, { recursive: true, force: true })
  const { template, project } = await combatProject(steps, strategyPath)
  const file = join(root, 'User', 'ScriptGroup', `${executionGroup}.json`)
  await mkdir(join(root, 'User', 'ScriptGroup'), { recursive: true })
  await session.track(file)
  await writeFile(file, JSON.stringify({ ...template, projects: [project] }, null, 2), 'utf8')
}

export function betterGiRunner(dragon: DragonLaunch): Adapter {
  return async (script: Script, options: RunOptions) => {
    const { command, installRoot: root } = await betterGiProgram(script.installation)
    const config: Input = { ...script.adapterConfig as Input ?? {}, command, installRoot: root }
    const account = script.accountConfig as Input ?? {}
    const log = options.log
    const report = new RunReport({ emit: event => options.task?.(event), notice: notice => options.notice?.(notice) })
    const session = options.files
    if (!session) throw new Error('当前 AUTO-MASC 未提供托管文件会话，请升级宿主后再运行 BetterGI')
    const desktop = script.executionTarget === 'desktop-session'
    await checkSessions(command, desktop, options.signal)
    let outcome: 'success' | 'error' | 'cancelled' = 'success'
    let extra: string | undefined

    async function phase(args: string[], logs: { success: RegExp; failure?: RegExp }, signal = options.signal) {
      // BetterGI allows one instance per session. Without its session named, it would claim the place of the main desktop's one.
      const processScript = { ...script, command, args: desktop ? [...args, '--instance', 'childSession'] : args, cwd: root, env: { ...script.env } }
      let success = false
      let failure: string | undefined
      await runObservedProcess(processScript, { ...options, signal }, { directory: join(root, 'log'), filenames: /^better-genshin-impact\d{8}\.log$/u }, {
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
      }, { closeOnCompletion: true })
    }

    try {
      options.signal.throwIfAborted()
      const credentials = await accountCredentials(account, options.credentials)

      // Account switch through BetterGI's own script. The MAS-side OCR switch of the original is not available.
      if (credentials?.gameAccount) {
        report.setPhase('switch')
        report.action('switch-account', '切换账号', 'started')
        try {
          let present = await ensureSwitchSubscription(root, false, session)
          if (!present) present = await ensureSwitchSubscription(root, true, session)
          await stopBetterGi(command, desktop, options.signal)
          if (!present && await rebuildRepositoryIfCheckoutFailed(root, script.id)) log('切换账号脚本上一轮仍未检出，已清理本地脚本仓库，由 BetterGI 启动时重建')
          await writeSwitchGroup(root, switchSettings(credentials.gameAccount, credentials.gamePassword, accountServer(account), optionalText(account, 'uid')), session)
          const timeout = AbortSignal.timeout(switchTimeoutMs)
          try {
            await phase(['--startGroups', switchGroupName], { success: new RegExp(`配置组 "${switchGroupName}" 执行结束`, 'u'), failure: /执行配置组任务时失败|任务启动失败|\[FTL\]/u },
              AbortSignal.any([options.signal, timeout]))
          } catch (error) {
            if (timeout.aborted && !options.signal.aborted) throw new Error('切换账号超时')
            throw error
          } finally {
            await stopBetterGi(command, desktop, new AbortController().signal).catch(() => undefined)
            await scrubSwitchGroup(root).catch(() => undefined)
            await recordSwitchCheckout(root, script.id).catch(() => undefined)
          }
          report.action('switch-account', '切换账号', 'completed')
        } catch (error) {
          report.action('switch-account', '切换账号', 'failed', error instanceof Error ? error.message : String(error))
          throw new Error(`切换账号失败，已中止任务：${error instanceof Error ? error.message : error}`, { cause: error })
        }
      }

      const groups = textList(account.groups)
      const useProfile = !groups.length
      const profile = optionalText(account, 'profile') || optionalText(config, 'profile')

      // Execution layer: the four combat tasks run in their own BetterGI process, driven by the plan, before the profile or
      // the account's config groups.
      const plan = parsePlan(account.executionPlan)
      const layer = account.useExecutionLayer !== false && plan.length > 0
      // The weekly tables are no longer read; running without them would run those steps every day with other settings.
      if (layer && usesWeeklyTables(account.executionPlan)) {
        throw new NonRetryableError('执行计划里还有按星期的秘境或地脉花设置，MASC 已不再按星期切换执行计划。'
          + '请在计划表的「导入」中使用「从执行计划导入按星期的秘境与地脉花」生成计划并绑定，再从执行计划中删除这些按星期的设置。')
      }
      let disabled: string[] = []
      try { const list = account.disabledTasks; disabled = typeof list === 'string' ? JSON.parse(list || '[]') : Array.isArray(list) ? list : [] } catch { disabled = [] }
      const excluded = new Set<string>(disabled)
      // A step the user switched off in the plan must not come back through the profile.
      if (layer) for (const step of plan) { const base = baseTask(step.name); if (base) excluded.add(base) }
      if (!useProfile) {
        const ignored = profileOnlyOverrides(account, disabled)
        if (ignored.length) log(`配置组模式不使用一条龙档案，以下覆盖项本次不生效：${ignored.join('、')}`)
      }
      // The global config below is read by BetterGI's tasks in both modes (config group scripts dispatch the same tasks),
      // so these overrides are written for profiles and config groups alike.
      const strategy = optionalText(account, 'autoBossStrategyName')
      const leaves: [string[], unknown][] = []
      if (account.dropStatistics !== false) leaves.push([['autoDomainConfig', 'rewardRecognitionEnabled'], true])
      const party = optionalText(account, 'partyName')
      if (party) leaves.push([['autoLeyLineOutcropConfig', 'team'], party], [['autoStygianOnslaughtConfig', 'fightTeamName'], party])
      const leyLine = { leyLineOutcropType: optionalText(account, 'leyLineOutcropType'), country: optionalText(account, 'leyLineCountry') }
      for (const [key, value] of Object.entries(leyLine)) if (value) leaves.push([['autoLeyLineOutcropConfig', key], value])
      if (strategy && await strategyExists(root, strategy)) {
        for (const keys of [['autoFightConfig', 'strategyName'], ['autoLeyLineOutcropConfig', 'fightConfig', 'strategyName'], ['autoStygianOnslaughtConfig', 'strategyName'], ['autoBossConfig', 'strategyName']]) leaves.push([keys, strategy])
      } else if (strategy) log(`战斗策略“${strategy}”在 BetterGI 的 User/AutoFight 中不可用，已忽略`)
      await session.patch(join(root, 'User', 'config.json'), leaves)

      if (layer) {
        const steps = combatSteps(plan, disabled)
        // Ley line steps without their own type or region take the account's (possibly planned) values.
        for (const step of steps) {
          if (baseTask(step.name) !== '自动地脉花') continue
          for (const [key, value] of Object.entries(leyLine)) if (value && !optionalStepText(step.settings[key])) step.settings[key] = value
        }
        if (account.useTeams === true) {
          const matched = applyTeams(steps, parseTeams(account.teams))
          if (matched) log(`队伍配置表已为 ${matched} 个战斗步骤选定队伍`)
        }
        if (steps.length) {
          const invalid = await normalizeStrategies(root, steps, strategy)
          if (invalid.length) log(`以下战斗策略不可用，已改用通用策略：${invalid.join('、')}`)
          const strategyPath = strategy && strategy !== builtinStrategy ? await resolveStrategyPath(root, strategy) ?? '' : ''
          await installExecutionLayer(root, steps, strategyPath, session)
          report.setPhase('execution')
          report.action('execution-layer', '战斗执行层', 'started')
          await stopBetterGi(command, desktop, options.signal)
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
          } finally { await stopBetterGi(command, desktop, new AbortController().signal).catch(() => undefined) }
        }
      }

      report.setPhase('dragon')
      let launchAccount = account
      let tasks: string[] | undefined
      if (useProfile) {
        if (!profile) throw new Error('请填写一条龙配置名称')
        // Always a per-run copy: it switches off BetterGI's own weekly plan besides applying the account's overrides.
        const temporary = await materializeProfile(root, profile, account, excluded, log, session)
        // BetterGI saves the profile it starts as the selected one; the session puts the user's choice back.
        await session.patch(join(root, 'User', 'config.json'), [[['selectedOneDragonFlowConfigName'], temporary.name]])
        launchAccount = { ...account, profile: temporary.name }
        tasks = temporary.taskNames
      }
      if (tasks && !tasks.length) {
        log('一条龙没有启用的任务，已跳过启动 BetterGI')
      } else {
        const launch = await dragon(config, launchAccount)
        if (tasks) report.setTaskNames(tasks)
        await stopBetterGi(command, desktop, options.signal)
        await phase(launch.args, { success: launch.logs.success, failure: launch.logs.failure ?? hardFailure })
      }
    } catch (error) {
      outcome = options.signal.aborted ? 'cancelled' : 'error'
      throw error
    } finally {
      const quiet = new AbortController().signal
      await stopBetterGi(command, desktop, quiet).catch(() => undefined)
      // Without a selected game profile BetterGI started the game itself and the host closes nothing (docs/contracts/targets.md §2.10),
      // so the game is closed here, as the original did by default. With a profile the host applies the close policy.
      if (options.target?.kind !== 'pc') await closeGames(desktop, quiet).catch(() => undefined)
      // BetterGI has exited here, so the host can safely undo this run's configuration changes once the run returns.
      try {
        const result = report.result(outcome, extra)
        if (result) options.result?.(result)
      } catch { /* an invalid report must not mask the run result */ }
    }
  }
}

export { combatTasks, exists }
