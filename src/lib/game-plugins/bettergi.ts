import { join } from 'node:path'
import { textList, type AdapterSpec } from '@auto-mas/plugin-sdk/server/adapters'
import type { InstallationSnapshot } from '@auto-mas/plugin-sdk/server/environment'
import { nativeConfigurationComponents, readNativeConfigurationFile } from '@auto-mas/plugin-sdk/server/native-config'
import type { OptionContext } from '@auto-mas/plugin-sdk/server/option-sources'
import { profileOption, profilesIn, profileSource } from '@auto-mas/plugin-sdk/server/profile-options'
import type { Component, Input } from '@auto-mas/plugin-sdk/server/ui'
import { configName, existingPath, optionalText, requiredText, windowsOnly } from '@auto-mas/plugin-sdk/server/native-program'
import { accountBattleFields, accountClock, accountSections, accountSwitchFields, builtinTasks, prepareBetterGiAccount, servers } from './bettergi-account.ts'
import { betterGiImporters, betterGiPlanFromLegacy } from './bettergi-importers.ts'
import { betterGiBosses, betterGiDomains, betterGiStrategies, bossDirectory, domainCatalogFile, strategyWatch } from './bettergi-options.ts'
import { betterGiKind, betterGiProgram, withProgram } from './bettergi-program.ts'
import { betterGiObserver } from './bettergi-report.ts'
import { betterGiIdle, betterGiRunner, closeOtherGames } from './bettergi-run.ts'

const profilesDirectory = (path: string) => join(path, 'User', 'OneDragon')
const groupsDirectory = (path: string) => join(path, 'User', 'ScriptGroup')
/** The BetterGI install chosen in the form or by the saved script (docs/contracts/options.md §2.3). */
const installRoot = async ({ installation }: OptionContext) => (await betterGiProgram(installation)).installRoot

async function groupOptions(root: string) {
  const directory = groupsDirectory(root)
  const files = await profilesIn(directory)
  const groups = new Map<string, number>()
  for (const { value } of files) {
    try {
      const contents = await readNativeConfigurationFile({ root, directory, file: `${value}.json` })
      const document = JSON.parse(contents.replace(/^\uFEFF/u, ''))
      const name = document?.Name ?? document?.name
      if (typeof name !== 'string' || name !== name.trim() || /[\u0000-\u001f]/u.test(name)) continue
      configName(name, 'BetterGI 配置组')
      groups.set(name, (groups.get(name) ?? 0) + 1)
    } catch { continue }
  }
  return [...groups].filter(([, count]) => count === 1)
    .map(([value]) => ({ value, label: value })).sort((a, b) => a.label.localeCompare(b.label))
}

export async function betterGiNativeConfiguration(config: Input, input: Input, installation: Pick<InstallationSnapshot, 'path'> | undefined) {
  const { command, installRoot: root } = await betterGiProgram(installation)
  const name = configName(optionalText(input, 'profile') || optionalText(config, 'profile'), '一条龙配置')
  return { command, root, directory: profilesDirectory(root), file: `${name}.json` }
}

export async function betterGiLaunch(config: Input, account: Input) {
  const command = requiredText(config, 'command', 'BetterGI.exe')
  const cwd = requiredText(config, 'installRoot', 'BetterGI 安装目录')
  const groups = textList(account.groups)
  const logs = { directory: join(cwd, 'log'), filenames: /^better-genshin-impact\d{8}\.log$/u, closeOnCompletion: true }
  if (groups.length) {
    const available = new Set((await groupOptions(cwd)).map(group => group.value))
    for (const name of groups) if (!available.has(name)) throw new Error(`BetterGI 配置组不存在或同名：${name}`)
    return { command, cwd, args: ['--startGroups', ...groups], logs: { ...logs,
      // Serilog quotes string arguments: TaskRunner writes `→ "任务结束"`, also after a failure, which the failure rule catches.
      success: /一条龙和配置组任务结束|^→ "任务结束"$/u,
      failure: /传入的配置组名称不存在|需要执行的配置组为空|执行脚本时发生异常|取消执行配置组|任务启动失败/u,
    } }
  }
  const profile = configName(optionalText(account, 'profile') || optionalText(config, 'profile'), '一条龙配置')
  // Upstream silently uses its selected profile if a supplied name is missing.
  await existingPath(join(profilesDirectory(cwd), `${profile}.json`), 'BetterGI 一条龙配置文件')
  return { command, cwd, args: ['startOneDragon', profile], logs: { ...logs, success: /一条龙和配置组任务结束/u } }
}

const record = (value: unknown): Input => value && typeof value === 'object' && !Array.isArray(value) ? value as Input : {}

/** Maps a migrated AUTO-MAS BetterGI script or account. Account credentials and notification settings are not carried over. */
export function betterGiFromLegacy(legacy: { type: string; config: Input }, scope: 'script' | 'account'): Input {
  if (!/^BetterGI(?:User)?Config$/iu.test(legacy.type)) return {}
  const config = legacy.config
  // The program is registered on the script program page and selected by the user.
  if (scope === 'script') return {}
  const result: Input = {}
  const text = (value: unknown) => typeof value === 'string' && value.trim() && !/[\u0000-\u001f]/u.test(value) && !value.includes('[redacted]') ? value.trim() : undefined
  const set = (key: string, value: unknown) => { if (value !== undefined) result[key] = value }
  const dragon = record(config.OneDragon), notify = record(config.Notify), swap = record(config.Switch)
  set('profile', text(record(config.Task).OneDragonConfigName))
  if (servers.includes(swap.Resource as never)) result.server = swap.Resource
  const uid = text(swap.Uid)
  if (uid && /^\d{6,12}$/u.test(uid)) result.uid = uid
  if (typeof notify.IfSendDropStatistics === 'boolean') result.dropStatistics = notify.IfSendDropStatistics
  if (Array.isArray(dragon.Groups)) {
    const disabled = builtinTasks.filter(name => !(dragon.Groups as unknown[]).includes(name))
    if (disabled.length) result.disabledTasks = disabled
  }
  set('dailyRewardPartyName', text(dragon.DailyRewardPartyName))
  set('partyName', text(dragon.PartyName))
  set('autoBossStrategyName', text(dragon.AutoBossStrategyName))
  if (typeof dragon.UseExecutionLayer === 'boolean') result.useExecutionLayer = dragon.UseExecutionLayer
  if (typeof dragon.IfUseTeams === 'boolean') result.useTeams = dragon.IfUseTeams
  for (const [key, source] of [['executionPlan', dragon.Plan], ['teams', dragon.Teams]] as const) {
    if (typeof source !== 'string' || !source.trim() || source.length > 200_000) continue
    try { JSON.parse(source); result[key] = source } catch { /* keep the form empty */ }
  }
  return result
}

function betterGiAccountTags(config: Input, account: Input) {
  const groups = textList(account.groups)
  if (groups.length) return groups.map(name => ({ text: `配置组：${name}`, tone: 'primary' as const }))
  const profile = optionalText(account, 'profile') || optionalText(config, 'profile')
  return profile ? [{ text: `一条龙：${profile}`, tone: 'primary' as const }] : []
}

const nativeProfileField = profileOption('profile', '一条龙档案', 'bettergi.profiles', 'scriptId', true)

export const bettergi: AdapterSpec & { accountTags: typeof betterGiAccountTags } = {
  id: 'bettergi', title: '原神 · BetterGI 原生一条龙', group: '游戏专项', supports: windowsOnly,
  description: '调用 BetterGI 0.45.3 以上的命名一条龙入口，并管理一条龙档案及配置组。在桌面分身中运行需要 0.63 以上。',
  runDefaults: { attempts: 3, idleMinutes: 10 },
  installation: { kinds: [betterGiKind], required: true },
  isolation: { mode: 'managed', idle: betterGiIdle },
  targets: {
    supports: [{ kind: 'pc' }, { kind: 'other', note: '由 BetterGI 按自身配置启动游戏，结束后关闭游戏' }],
    desktopSession: true,
    games: ['genshin'],
    close: 'always',
    beforeLaunch: closeOtherGames,
  },
  notices: [
    { key: 'fatal', title: 'BetterGI 致命错误', level: 'error' },
    { key: 'party', title: '战斗队伍未找到', level: 'warning' },
    { key: 'combat-script', title: '缺少战斗脚本', level: 'warning' },
    { key: 'back-to-main', title: '未能返回主界面', level: 'warning' },
    { key: 'task-lock', title: '任务启动失败', level: 'error' },
    { key: 'missing', title: '战斗任务未执行', level: 'error' },
  ],
  exceptions: [{
    kind: 'isolation.tool-state',
    summary: '切换账号时在 BetterGI 的脚本仓库中订阅 SwitchAccountMultipleMode 脚本；脚本仓库检出失败时会删除本地仓库以便重新检出。订阅和下载的脚本会保留。',
    reason: 'BetterGI 只能运行已订阅并由它自己检出的仓库脚本，每次运行后删除会导致下次重新下载。',
    scope: ['User/Subscriptions/bettergi-scripts-list.json', 'User/JsScript/SwitchAccountMultipleMode', 'Repos/bettergi-scripts-list'],
  }, {
    kind: 'option.local-format',
    summary: '秘境名称的选项读取 BetterGI 安装目录中的传送点数据 GameTask/AutoTrackPath/Assets/tp.json，首领名称的选项取自 GameTask/AutoBoss/Assets/Pathing 的路线文件名，BetterGI 更新后可能暂时读不出来',
    reason: 'BetterGI 没有公开的秘境和首领列表：它自己从 tp.json 按秘境类型筛选秘境名称，首领名称写在代码里，但每个首领都有同名的路线文件。',
    scope: ['bettergi.domains', 'bettergi.bosses'],
  }, {
    kind: 'option.hardcoded',
    summary: '合成台地区、冒险家协会地区、地脉花类型和地脉花地区的选项写在插件里，账号覆盖和一条龙队列表单都用这份列表，游戏新增地区后需要更新插件',
    reason: 'BetterGI 的地区和地脉花类型列表写在它的界面代码里，安装目录中没有可读的数据文件。',
    scope: ['od_CraftingBenchCountry', 'od_AdventurersGuildCountry', 'CraftingBenchCountry', 'AdventurersGuildCountry', 'leyLineOutcropType', 'leyLineCountry'],
  }, {
    kind: 'isolation.partial-override',
    summary: '账号填写了配置组时，一条龙覆盖项、每日奖励队伍和本账号跳过的内置任务不生效，通用战斗队伍和策略只写入 BetterGI 全局配置；运行时填写了这些项会在日志中列出',
    reason: 'BetterGI 配置组不读取一条龙档案',
    scope: ['groups:od_*', 'groups:dailyRewardPartyName', 'groups:partyName', 'groups:autoBossStrategyName', 'groups:disabledTasks'],
  }],
  optionSources: {
    'bettergi.profiles': profileSource(async context => profilesDirectory(await installRoot(context))),
    'bettergi.groups': {
      cache: { key: installRoot, watch: async context => [groupsDirectory(await installRoot(context))] },
      resolve: async context => groupOptions(await installRoot(context)),
    },
    'bettergi.domains': {
      localFormat: true,
      cache: { key: installRoot, watch: async context => [domainCatalogFile(await installRoot(context))] },
      resolve: async context => betterGiDomains(await installRoot(context)),
    },
    'bettergi.bosses': {
      localFormat: true,
      cache: { key: installRoot, watch: async context => [bossDirectory(await installRoot(context))] },
      resolve: async context => betterGiBosses(await installRoot(context)),
    },
    'bettergi.strategies': {
      cache: { key: installRoot, watch: async context => strategyWatch(await installRoot(context)) },
      resolve: async context => betterGiStrategies(await installRoot(context)),
    },
  },
  observeLog: () => betterGiObserver(),
  fromLegacy: betterGiFromLegacy,
  gameClock: accountClock,
  plans: { importers: betterGiImporters(betterGiNativeConfiguration), fromLegacy: betterGiPlanFromLegacy },
  scriptFields: [profileOption('profile', '默认一条龙配置名称', 'bettergi.profiles', 'installationId', true)],
  accountFields: [
    { ...profileOption('profile', '一条龙档案', 'bettergi.profiles', 'scriptId'), section: '运行内容', hint: '留空使用托管配置的默认档案。' },
    { key: 'groups', kind: 'multiselect', label: '配置组', section: '运行内容', source: 'bettergi.groups', sourceBy: 'scriptId',
      hint: '按列表顺序交给支持 --startGroups 的 BetterGI。填写后不运行一条龙档案；BetterGI 配置组不读取一条龙档案，「一条龙覆盖」各项、每日奖励队伍和本账号跳过的内置任务不生效，通用战斗队伍和策略只有写入 BetterGI 全局配置的部分生效。' },
    ...accountSwitchFields, ...accountBattleFields,
  ],
  accountSections,
  prepareAccount: async (_script, input) => prepareBetterGiAccount(input),
  accountTags: betterGiAccountTags,
  detailComponents: script => {
    const initial = { profile: optionalText(script.adapterConfig as Input ?? {}, 'profile') }
    const queueEditor: Component = {
      type: 'form', title: '编辑 BetterGI 一条龙队列', action: 'bettergi.native.edit', fixed: { scriptId: script.id }, initial,
      fields: [
        nativeProfileField,
        { key: 'queue', label: '任务顺序和状态', kind: 'form', form: 'bettergi.queue', sourceBy: 'profile', required: true, maxLength: 100_000 },
        { key: 'confirmed', label: '确认写入所选档案，所有使用此档案的账号都会采用新队列', kind: 'boolean' },
      ],
      submitLabel: '保存一条龙队列', result: true,
    }
    const native = nativeConfigurationComponents('bettergi', script).map(widget => {
      if (widget.action === 'bettergi.native.backup') return { ...widget, initial, fields: [nativeProfileField] }
      if (widget.action === 'bettergi.native.restore') return {
        ...widget, initial, fields: [nativeProfileField, ...widget.fields!.map(field => field.key === 'backupId'
          ? { ...field, sourceBy: 'profile', sourceInputs: ['scriptId'] } : field)],
      }
      return widget
    })
    return [queueEditor, ...native]
  },
  prepare: async (input, _previous, context) => {
    const config = { profile: requiredText(input, 'profile', '一条龙配置名称') }
    await betterGiLaunch(await withProgram(config, context?.installation), {})
    return config
  },
  validateRun: async script => {
    await betterGiLaunch(await withProgram(script.adapterConfig as Input ?? {}, script.installation), script.accountConfig as Input ?? {})
  },
  run: betterGiRunner(betterGiLaunch),
}
