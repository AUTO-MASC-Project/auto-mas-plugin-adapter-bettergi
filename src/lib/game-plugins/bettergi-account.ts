import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { applyEdits, modify, parse } from 'jsonc-parser'
import { CredentialVault, type EncryptedCredential } from '@auto-mas/plugin-sdk/server/community/vault'
import type { Field, FormSection, Input } from '@auto-mas/plugin-sdk/server/ui'
import { optionalText } from '../../shared/game-plugins/native.ts'
import { settings as oneDragonSettings } from './bettergi-queue.ts'

export const builtinTasks = ['领取邮件', '合成树脂', '自动秘境', '自动地脉花', '自动幽境危战', '自动首领讨伐', '领取尘歌壶奖励', '领取每日奖励'] as const
export const servers = ['官服', 'B服', '亚服', '欧服', '美服', '港澳台服'] as const
export type Server = typeof servers[number]

export const switchGroupName = 'MAS切换账号'
const scriptFolder = 'SwitchAccountMultipleMode'
const scriptRepoPath = `js/${scriptFolder}`

let vault: CredentialVault | undefined
let storage = ''
export function configureAccountStorage(dataDir: string) {
  vault = new CredentialVault(dataDir, 'plugin')
  storage = dataDir
}
function requireVault() {
  if (!vault) throw new Error('宿主未提供加密存储，无法保存或使用账号凭据')
  return vault
}

const secretKeys = ['gameAccount', 'gamePassword'] as const
const secretKey = (key: typeof secretKeys[number]) => `${key}Secret`
const secretContext = (key: typeof secretKeys[number]) => `bettergi-account:${key}`

function isSecret(value: unknown): value is EncryptedCredential {
  return !!value && typeof value === 'object' && (value as EncryptedCredential).version === 1
    && ['nonce', 'cipher', 'tag'].every(key => typeof (value as Record<string, unknown>)[key] === 'string')
}

/** Overrides the account may apply on top of the chosen profile. Keys not listed in `common` get an `od_` field. */
const commonOverrides = ['DailyRewardPartyName', 'PartyName', 'AutoBossStrategyName'] as const
export const overrideFieldKey = (key: string) => commonOverrides.includes(key as never)
  ? key.charAt(0).toLowerCase() + key.slice(1) : `od_${key}`

const unset = { label: '不覆盖', value: '' }
export const credentialsSection = '登录凭证'
const teamSection = '队伍与策略覆盖'
const overrideSection = (section: string) => `一条龙覆盖 · ${section}`
const taskSection = '任务调整'
const executionSection = '战斗执行层'
function overrideFields(): Field[] {
  const common: Field[] = [
    { key: overrideFieldKey('DailyRewardPartyName'), label: '每日奖励队伍', section: teamSection },
    { key: overrideFieldKey('PartyName'), label: '通用战斗队伍', section: teamSection, hint: '同时用于秘境、地脉花、幽境危战和首领讨伐。' },
    { key: overrideFieldKey('AutoBossStrategyName'), label: '通用战斗策略', section: teamSection },
  ]
  const rest = Object.entries(oneDragonSettings).filter(([key]) => !commonOverrides.includes(key as never)).map(([key, setting]): Field => {
    const base = { key: overrideFieldKey(key), label: setting.label, section: overrideSection(setting.section) }
    if (setting.kind === 'boolean') return { ...base, kind: 'select', options: [unset, { label: '开启', value: 'true' }, { label: '关闭', value: 'false' }] }
    if (setting.kind === 'number') return { ...base, kind: 'number', hint: '留空不覆盖' }
    if (setting.options) return { ...base, kind: 'select', options: [unset, ...setting.options.map(value => ({ label: value, value }))] }
    return base
  })
  return [...common, ...rest]
}

export const accountSwitchFields: Field[] = [
  { key: 'gameAccount', label: '游戏账号', kind: 'password', hint: '手机号、邮箱或B站用户名。已保存的内容不会回显，留空保持不变；从未设置时不切换账号。' },
  { key: 'gamePassword', label: '游戏密码', kind: 'password', hint: '填写后用“账号+密码+OCR”登录，留空则按下拉列表选择账号。' },
  { key: 'server', label: '游戏服务器', kind: 'select', default: '官服', options: servers.map(value => ({ label: value, value })), hint: 'B服强制使用“B服切换另一个账号匹配+键鼠”方式。' },
  { key: 'uid', label: 'UID', hint: '切换账号后用它确认当前账号，留空则不校验。' },
  { key: 'gamePath', label: '游戏客户端路径', kind: 'hostpath', hint: '留空使用 BetterGI 全局配置的路径。混服账号可分别指定官服、B服或国际服客户端，不改动 BetterGI 全局配置。' },
  { key: 'clearCredentials', label: '清除已保存的账号和密码', kind: 'boolean' },
].map(field => ({ ...field, section: credentialsSection }))

export const accountBattleFields: Field[] = [
  { key: 'disabledTasks', label: '本账号跳过的内置任务', kind: 'multiselect', ordered: false, section: taskSection, options: builtinTasks.map(value => ({ label: value, value })), hint: '在所选一条龙档案的基础上为本账号关闭这些任务，不会改动共享档案。' },
  { key: 'dropStatistics', label: '统计掉落', kind: 'boolean', default: true, section: taskSection, hint: '运行期间临时开启秘境和首领讨伐的奖励识别，并在运行结果中汇总掉落。' },
  ...overrideFields(),
  { key: 'useExecutionLayer', label: '启用战斗执行层', kind: 'boolean', default: true, section: executionSection, hint: '填写执行计划后，秘境、地脉花、幽境危战和首领讨伐按计划由执行层单独运行，一条龙只运行其余任务。' },
  { key: 'useTeams', label: '启用队伍配置表', kind: 'boolean', default: false, section: executionSection },
  { key: 'plan', label: '执行计划（JSON）', kind: 'textarea', section: executionSection, hint: '格式 {"version":1,"steps":[{"name":"自动秘境","enabled":true,"settings":{"domainName":"…","partyName":"…"}}]}。同一类型可用“自动秘境-副本A”命名多个实例。留空则不使用执行层。' },
  { key: 'teams', label: '队伍配置表（JSON）', kind: 'textarea', section: executionSection, hint: '[{"name":"队伍名","strategy":"策略名","enabled":true,"scenes":{"domain":[{"domain":"秘境名"}],"leyline":[{"country":"地区","type":"类型"}],"boss":[{"boss":"首领名"}]}}]。命中多个队伍时随机选一个，仅对执行计划中的秘境、地脉花、首领讨伐生效。' },
]

export const accountSections: FormSection[] = [
  { title: '运行内容', description: '这个账号运行的一条龙档案或配置组。' },
  { title: credentialsSection, description: '切换到这个账号所需的信息。账号和密码加密保存，不会回显。' },
  { title: taskSection, description: '只作用于本账号，不会改动共享的一条龙档案。' },
  { title: teamSection, description: '留空沿用一条龙档案的设置。', collapsed: true },
  ...['日常奖励', '秘境', '首领讨伐'].map(section => ({ title: overrideSection(section), description: '选择“不覆盖”或留空时沿用档案设置。', collapsed: true })),
  { title: executionSection, description: '按 JSON 计划单独运行战斗任务，适合需要多套队伍的账号。', collapsed: true },
]

const text = (value: unknown, label: string, max = 200) => {
  if (value === undefined || value === null || value === '') return ''
  if (typeof value !== 'string' || /[\u0000-\u001f]/u.test(value) || value.length > max) throw new Error(`${label}必须是不超过 ${max} 字符的单行文本`)
  return value
}

/** Seals credentials, keeps previously saved ones when the form leaves them blank, and validates the rest. */
export async function prepareBetterGiAccount(input: Input, previous?: Input): Promise<Input> {
  const output: Input = { ...input }
  const clear = output.clearCredentials === true
  delete output.clearCredentials
  for (const key of secretKeys) {
    const raw = text(output[key], key === 'gameAccount' ? '游戏账号' : '游戏密码', 256)
    delete output[key]
    const old = previous?.[secretKey(key)]
    if (clear) { delete output[secretKey(key)]; continue }
    if (raw) output[secretKey(key)] = await requireVault().seal(secretContext(key), raw)
    else if (isSecret(old)) output[secretKey(key)] = old
    else delete output[secretKey(key)]
  }
  if (output.gamePasswordSecret && !output.gameAccountSecret) throw new Error('填写密码前请先填写游戏账号')
  if (output.server !== undefined && output.server !== '' && !servers.includes(output.server as Server)) throw new Error('游戏服务器无效')
  const uid = text(output.uid, 'UID', 20)
  if (uid && !/^\d{6,12}$/u.test(uid)) throw new Error('UID 必须是 6 到 12 位数字')
  output.uid = uid
  const gamePath = text(output.gamePath, '游戏客户端路径', 1024)
  if (gamePath) {
    const name = gamePath.split(/[\\/]/u).pop()!.toLowerCase()
    if (!['yuanshen.exe', 'genshinimpact.exe'].includes(name)) throw new Error('游戏客户端必须是 YuanShen.exe 或 GenshinImpact.exe')
  }
  output.gamePath = gamePath
  for (const key of ['plan', 'teams'] as const) {
    const value = output[key]
    if (typeof value !== 'string' || !value.trim()) { delete output[key]; continue }
    if (value.length > 200_000) throw new Error(key === 'plan' ? '执行计划过大' : '队伍配置表过大')
    let parsed: unknown
    try { parsed = JSON.parse(value) } catch { throw new Error(`${key === 'plan' ? '执行计划' : '队伍配置表'}不是有效的 JSON`) }
    const list = key === 'plan' && parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Input).steps : parsed
    if (!Array.isArray(list)) throw new Error(key === 'plan' ? '执行计划需要包含 steps 数组' : '队伍配置表必须是数组')
    output[key] = JSON.stringify(parsed)
  }
  const disabled = output.disabledTasks
  if (disabled !== undefined) {
    const list = typeof disabled === 'string' ? JSON.parse(disabled || '[]') : disabled
    if (!Array.isArray(list) || list.some(name => !builtinTasks.includes(name))) throw new Error('跳过的内置任务无效')
  }
  return output
}

export async function accountCredentials(account: Input) {
  const out: { gameAccount: string; gamePassword: string } = { gameAccount: '', gamePassword: '' }
  for (const key of secretKeys) {
    const secret = account[secretKey(key)]
    if (isSecret(secret)) out[key] = await requireVault().reveal(secretContext(key), secret)
  }
  return out
}

export const hasSwitchAccount = (account: Input) => isSecret(account.gameAccountSecret)

export function accountServer(account: Input): Server {
  const value = optionalText(account, 'server')
  return servers.includes(value as Server) ? value as Server : '官服'
}

const resourceMap: Record<Server, { global: boolean; server: string; mode?: string }> = {
  官服: { global: false, server: '不切换服务器' },
  B服: { global: false, server: '不切换服务器', mode: 'B服切换另一个账号匹配+键鼠' },
  亚服: { global: true, server: 'Asia' },
  欧服: { global: true, server: 'Europe' },
  美服: { global: true, server: 'America' },
  港澳台服: { global: true, server: 'TW,HK,MO' },
}

/** Mirrors the character mask the game uses in its account drop-down. */
export function maskAccount(account: string) {
  account = account.trim()
  if (account.includes('@')) {
    const at = account.indexOf('@')
    const local = account.slice(0, at)
    return local.length <= 2 ? account : `${local.slice(0, 2)}****${local.slice(-1)}${account.slice(at)}`
  }
  return /^\d{11}$/u.test(account) ? `${account.slice(0, 3)}******${account.slice(-2)}` : account
}

export function switchSettings(account: string, password: string, server: Server, uid: string) {
  const resource = resourceMap[server]
  const mode = resource.mode ?? (password ? '账号+密码+OCR' : '下拉列表')
  return {
    Modes: mode, username: mode === '下拉列表' ? maskAccount(account) : account.trim(), password,
    GlobalAccount: resource.global, Servers: resource.server, uid,
  }
}

const groupFile = (root: string) => join(root, 'User', 'ScriptGroup', `${switchGroupName}.json`)

async function readJson(path: string): Promise<unknown> {
  try { return parse((await readFile(path, 'utf8')).replace(/^﻿/u, '')) } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
}

async function writeJson(path: string, value: unknown) {
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, JSON.stringify(value, null, 2), 'utf8')
}

export async function resourceJson(name: string): Promise<Record<string, any>> {
  const path = new URL(`../../resources/${name}`, import.meta.url)
  const value = JSON.parse((await readFile(path, 'utf8')).replace(/^﻿/u, ''))
  if (!value || typeof value !== 'object' || !Array.isArray(value.projects) || !value.projects[0] || typeof value.projects[0] !== 'object') {
    throw new Error(`配置组模板无效：${name}`)
  }
  return value
}

const exists = (path: string) => stat(path).then(() => true, () => false)
const scriptDirectory = (root: string) => join(root, 'User', 'JsScript', scriptFolder)
const markerFile = (scriptId: string) => join(storage, `bettergi-switch-${scriptId.replace(/[^\w-]/gu, '_')}.failed`)

/** Subscribes the switch script in BetterGI's script repository and turns on its background update. Returns whether the script is installed. */
export async function ensureSwitchSubscription(root: string, syncUpdate: boolean) {
  const subscription = join(root, 'User', 'Subscriptions', 'bettergi-scripts-list.json')
  const current = await readJson(subscription)
  const list = Array.isArray(current) ? current.map(String) : []
  if (!list.includes(scriptRepoPath)) await writeJson(subscription, [...list, scriptRepoPath])
  const configPath = join(root, 'User', 'config.json')
  let raw = ''
  try { raw = (await readFile(configPath, 'utf8')).replace(/^﻿/u, '') } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  let updated = raw.trim() || '{}'
  const edit = (path: (string | number)[], value: unknown) => { updated = applyEdits(updated, modify(updated, path, value, { formattingOptions: { insertSpaces: true, tabSize: 2 } })) }
  edit(['scriptConfig', 'autoUpdateBeforeCommandLineRun'], syncUpdate)
  edit(['scriptConfig', 'autoUpdateSubscribedScripts'], true)
  edit(['scriptConfig', 'selectedChannelName'], 'CNB')
  if (updated !== raw) {
    await mkdir(dirname(configPath), { recursive: true })
    await writeFile(configPath, updated, 'utf8')
  }
  return exists(scriptDirectory(root))
}

/** Deletes the local script repository when the previous run left the switch script missing. Call only when no BetterGI is running. */
export async function rebuildRepositoryIfCheckoutFailed(root: string, scriptId: string) {
  if (await exists(scriptDirectory(root))) { await rm(markerFile(scriptId), { force: true }); return false }
  if (!await exists(markerFile(scriptId))) return false
  await rm(join(root, 'Repos', 'bettergi-scripts-list'), { recursive: true, force: true })
  await rm(markerFile(scriptId), { force: true })
  return true
}

export async function recordSwitchCheckout(root: string, scriptId: string) {
  if (await exists(scriptDirectory(root))) { await rm(markerFile(scriptId), { force: true }); return true }
  await writeFile(markerFile(scriptId), new Date().toISOString(), 'utf8')
  return false
}

export async function writeSwitchGroup(root: string, values: ReturnType<typeof switchSettings>) {
  const template = await resourceJson(`${switchGroupName}.json`)
  template.projects[0].folderName = scriptFolder
  template.projects[0].jsScriptSettingsObject = values
  await writeJson(groupFile(root), template)
}

/** Blanks the password and masks the account so no plain credential stays on disk after the switch. */
export async function scrubSwitchGroup(root: string) {
  const path = groupFile(root)
  const data = await readJson(path) as { projects?: { jsScriptSettingsObject?: Record<string, unknown> }[] } | undefined
  if (!data || !Array.isArray(data.projects)) return
  for (const project of data.projects) {
    const values = project?.jsScriptSettingsObject
    if (!values || typeof values !== 'object') continue
    values.password = ''
    values.username = maskAccount(String(values.username ?? ''))
  }
  await writeJson(path, data)
}
