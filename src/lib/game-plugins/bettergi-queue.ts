import { createHash } from 'node:crypto'
import { applyEdits, findNodeAtLocation, modify, parseTree } from 'jsonc-parser'
import { changesRevision, formChanges, type FieldForm } from '@auto-mas/plugin-sdk/server/field-forms'
import type { Field, FieldOption } from '@auto-mas/plugin-sdk/server/fields'
import type { Input } from '@auto-mas/plugin-sdk/server/ui'
import { autoStrategyName } from './bettergi-options.ts'

type Base = { label: string; section: '日常奖励' | '秘境' | '首领讨伐'; hint?: string }
export type Setting = Base & ({ kind: 'text'; options?: string[] } | { kind: 'boolean' } | { kind: 'number'; min: number; max?: number })
const craftingRegions = ['枫丹', '稻妻', '璃月', '蒙德']
export const settings: Record<string, Setting> = {
  CraftingBenchCountry: { label: '合成台地区', section: '日常奖励', kind: 'text', options: craftingRegions },
  AdventurersGuildCountry: { label: '冒险家协会地区', section: '日常奖励', kind: 'text', options: ['挪德卡莱', ...craftingRegions] },
  DailyRewardPartyName: { label: '每日奖励队伍', section: '日常奖励', kind: 'text', hint: '留空使用当前队伍。' },
  DomainName: { label: '秘境名称', section: '秘境', kind: 'text' },
  PartyName: { label: '秘境队伍', section: '秘境', kind: 'text', hint: '留空使用当前队伍。' },
  SundayEverySelectedValue: { label: '周日奖励序号', section: '秘境', kind: 'text', options: ['0', '1', '2', '3'], hint: '周日或限时开放全部秘境时领取第几个奖励，0 表示不指定。' },
  MinResinToKeep: { label: '保留原粹树脂', section: '秘境', kind: 'number', min: 0, max: 200 },
  AutoBossName: { label: '首领名称', section: '首领讨伐', kind: 'text' },
  AutoBossTeamName: { label: '首领讨伐队伍', section: '首领讨伐', kind: 'text' },
  AutoBossStrategyName: { label: '首领讨伐策略', section: '首领讨伐', kind: 'text' },
  AutoBossSpecifyRunCount: { label: '指定首领讨伐次数', section: '首领讨伐', kind: 'boolean' },
  AutoBossRunCount: { label: '首领讨伐次数', section: '首领讨伐', kind: 'number', min: 1 },
  AutoBossUseTransientResin: { label: '使用须臾树脂', section: '首领讨伐', kind: 'boolean' },
  AutoBossUseFragileResin: { label: '使用脆弱树脂', section: '首领讨伐', kind: 'boolean' },
  AutoBossReviveRetryCount: { label: '复活重试次数', section: '首领讨伐', kind: 'number', min: 0 },
  AutoBossReturnToStatueAfterEachRound: { label: '每轮后返回神像', section: '首领讨伐', kind: 'boolean' },
  AutoBossRewardRecognitionEnabled: { label: '启用首领奖励识别', section: '首领讨伐', kind: 'boolean' },
  AutoBossTimeout: { label: '讨伐超时（秒）', section: '首领讨伐', kind: 'number', min: 1 },
}

function object(value: unknown): Input {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('BetterGI 一条龙档案格式无效')
  return value as Input
}

function queueDocument(contents: string, file: string) {
  const revision = createHash('sha256').update(file).update('\0').update(contents).digest('hex')
  const body = contents.replace(/^\uFEFF/u, '')
  const config = object(JSON.parse(body))
  const definitions = config.TaskDefinitions == null ? {} : object(config.TaskDefinitions)
  const named = Object.keys(definitions).length === 0
  const order = config.TaskOrder ?? []
  if (!Array.isArray(order)) throw new Error('BetterGI 一条龙任务顺序格式无效')
  const enabled = object(config.TaskEnabledList)
  const tree = order.length ? undefined : parseTree(body)
  const enabledNode = tree && findNodeAtLocation(tree, ['TaskEnabledList'])
  // Older BetterGI versions use JSON property order. Object.keys would reorder numeric task names.
  const keys: unknown[] = order.length ? order : enabledNode?.children?.map(property => property.children?.[0].value) ?? []
  if (new Set(keys).size !== keys.length || keys.length > 500
    || !keys.every((id): id is string => typeof id === 'string' && id.length > 0 && id.length <= 100
      && (named ? typeof enabled[id] === 'boolean' && Object.hasOwn(enabled, id)
        : Object.hasOwn(definitions, id) && typeof definitions[id] === 'string'
          && (!Object.hasOwn(enabled, id) || typeof enabled[id] === 'boolean')))) {
    throw new Error('BetterGI 一条龙任务队列格式无效')
  }
  const snapshot = {
    revision, tasks: keys.map(id => ({ id, name: named ? id : definitions[id] as string, enabled: ownEnabled(enabled, id) })),
    settings: Object.entries(settings).flatMap(([key, field]) => validSetting(field, config[key])
      ? [{ key, ...field, value: config[key] as string | boolean | number }] : []),
  }
  return { snapshot, orderedMap: named ? enabledNode : undefined }
}

export function readBetterGiQueue(contents: string, file: string) {
  return queueDocument(contents, file).snapshot
}

/** The sections of the queue form in display order. Their keys are the entries of the submitted changes. */
const sections: { key: string; title: Setting['section']; description: string }[] = [
  { key: 'daily', title: '日常奖励', description: '合成树脂、冒险家协会和每日奖励使用的地区与队伍。' },
  { key: 'domain', title: '秘境', description: '自动秘境的目标、队伍和树脂保留。' },
  { key: 'boss', title: '首领讨伐', description: '首领讨伐的目标、次数和树脂使用。' },
]
const none = { label: '不指定', value: '' }
/** Settings picked from the BetterGI install (docs/contracts/options.md §3.2); names outside the list stay allowed. */
const sourcedSettings: Record<string, { source: string; options: FieldOption[] }> = {
  DomainName: { source: 'bettergi.domains', options: [none] },
  AutoBossName: { source: 'bettergi.bosses', options: [none] },
  AutoBossStrategyName: { source: 'bettergi.strategies', options: [none, { label: '按队伍匹配', value: autoStrategyName }] },
}

function settingField(key: string, setting: Setting): Field {
  const base = { key, label: setting.label, ...setting.hint ? { hint: setting.hint } : {} }
  if (Object.hasOwn(sourcedSettings, key)) return { ...base, kind: 'select', allowCustom: true, sourceBy: 'scriptId', ...sourcedSettings[key] }
  if (setting.kind === 'boolean') return { ...base, kind: 'boolean' }
  if (setting.kind === 'number') return { ...base, kind: 'number', min: setting.min, max: setting.max ?? settingNumberMax, step: 1 }
  if (setting.options) return { ...base, kind: 'select', required: true, options: setting.options.map(value => ({ label: value, value })) }
  return { ...base, maxLength: settingTextLength }
}

/** The form of one profile: its task order and the settings the profile holds. */
export function betterGiQueueForm(contents: string, file: string): FieldForm {
  const { revision, tasks, settings: current } = readBetterGiQueue(contents, file)
  return { revision, reload: '重新读取档案', blocks: [
    { type: 'tasks', key: 'tasks', description: '拖动或用箭头调整顺序，关闭的任务不会执行。', empty: '此档案没有任务',
      items: tasks.map(({ id, name, enabled }) => ({ id, label: name, enabled })) },
    ...sections.flatMap(({ key, title, description }, index) => {
      const fields = current.filter(field => field.section === title)
      return fields.length ? [{ type: 'fields' as const, key, title, description, collapsed: index > 0,
        fields: fields.map(field => settingField(field.key, field)), values: Object.fromEntries(fields.map(field => [field.key, field.value])) }] : []
    }),
  ] }
}

function ownEnabled(enabled: Input, id: string) {
  return !Object.hasOwn(enabled, id) || enabled[id] === true
}

/** Limits BetterGI accepts for profile settings, also declared on the account override fields. */
export const settingTextLength = 160
export const settingNumberMax = 2_147_483_647

export function validSetting(field: Setting, value: unknown) {
  if (field.kind === 'text') return typeof value === 'string' && value.length <= settingTextLength && !/[\u0000-\u001f]/u.test(value)
    && (!field.options || field.options.includes(value))
  if (field.kind === 'boolean') return typeof value === 'boolean'
  return typeof value === 'number' && Number.isInteger(value) && value >= field.min
    && value <= (field.max ?? settingNumberMax)
}

export function updateBetterGiQueue(contents: string, input: Input, file: string) {
  const { snapshot: { revision, tasks, settings: currentSettings }, orderedMap } = queueDocument(contents, file)
  if (typeof input.queue !== 'string' || input.queue.length > 100_000) throw new Error('请选择并调整一条龙任务')
  if (changesRevision(input.queue) !== revision) throw new Error('一条龙档案已变更，请重新读取档案后再保存')
  const { tasks: queue = tasks, ...changes } = formChanges(input.queue)
  const known = new Map(tasks.map(task => [task.id, task]))
  if (!Array.isArray(queue) || queue.length !== known.size) throw new Error('一条龙任务列表已变更')
  const requested = queue.map(value => {
    const task = object(value)
    if (typeof task.id !== 'string' || !known.has(task.id) || typeof task.enabled !== 'boolean') {
      throw new Error('一条龙任务或状态无效')
    }
    return { id: task.id, enabled: task.enabled }
  })
  if (new Set(requested.map(task => task.id)).size !== known.size) throw new Error('一条龙任务重复')
  const bom = contents.startsWith('\uFEFF') ? '\uFEFF' : ''
  let updated = contents.slice(bom.length)
  const moved = requested.some((task, index) => task.id !== tasks[index].id)
  if (moved && orderedMap) {
    const map = `{${requested.map(({ id, enabled }) => `${JSON.stringify(id)}: ${enabled}`).join(', ')}}`
    updated = updated.slice(0, orderedMap.offset) + map + updated.slice(orderedMap.offset + orderedMap.length)
  } else {
    if (moved) updated = applyEdits(updated, modify(updated, ['TaskOrder'], requested.map(task => task.id), {}))
    for (const task of requested) {
      if (task.enabled !== known.get(task.id)?.enabled) {
        updated = applyEdits(updated, modify(updated, ['TaskEnabledList', task.id], task.enabled, {}))
      }
    }
  }
  const knownSettings = new Map(currentSettings.map(field => [field.key, field]))
  for (const [key, value] of Object.values(changes).flatMap(section => Object.entries(object(section)))) {
    const field = knownSettings.get(key)
    if (!field || !validSetting(field, value)) throw new Error('BetterGI 一条龙设置或数值无效')
    if (value !== field.value) updated = applyEdits(updated, modify(updated, [key], value, {}))
  }
  return bom + updated
}
