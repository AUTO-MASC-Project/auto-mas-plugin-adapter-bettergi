import { createHash } from 'node:crypto'
import { applyEdits, modify } from 'jsonc-parser'
import type { Input } from '@auto-mas/plugin-sdk/server/ui'

function object(value: unknown): Input {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('BetterGI 一条龙档案格式无效')
  return value as Input
}

export function readBetterGiQueue(contents: string, file: string) {
  const revision = createHash('sha256').update(file).update('\0').update(contents).digest('hex')
  const config = object(JSON.parse(contents.replace(/^\uFEFF/u, '')))
  const order: unknown = config.TaskOrder
  const definitions = object(config.TaskDefinitions)
  const enabled = object(config.TaskEnabledList)
  if (!Array.isArray(order) || new Set(order).size !== order.length || order.length > 500
    || !order.every(id => typeof id === 'string' && id.length > 0 && id.length <= 100 && Object.hasOwn(definitions, id)
      && typeof definitions[id] === 'string' && (!Object.hasOwn(enabled, id) || typeof enabled[id] === 'boolean'))) {
    throw new Error('BetterGI 一条龙任务队列格式无效')
  }
  return { revision, tasks: order.map((id: string) => ({ id, name: definitions[id] as string, enabled: ownEnabled(enabled, id) })) }
}

function ownEnabled(enabled: Input, id: string) {
  return !Object.hasOwn(enabled, id) || enabled[id] === true
}

export function updateBetterGiQueue(contents: string, input: Input, file: string) {
  const { revision, tasks } = readBetterGiQueue(contents, file)
  if (typeof input.queue !== 'string' || input.queue.length > 100_000) throw new Error('请选择并调整一条龙任务')
  const draft = object(JSON.parse(input.queue))
  if (draft.revision !== revision) throw new Error('一条龙档案已变更，请刷新队列后再保存')
  const known = new Map(tasks.map(task => [task.id, task]))
  if (!Array.isArray(draft.tasks) || draft.tasks.length !== known.size) throw new Error('一条龙任务列表已变更')
  const requested = draft.tasks.map(value => {
    const task = object(value)
    if (typeof task.id !== 'string' || !known.has(task.id) || typeof task.enabled !== 'boolean') {
      throw new Error('一条龙任务或状态无效')
    }
    return { id: task.id, enabled: task.enabled }
  })
  if (new Set(requested.map(task => task.id)).size !== known.size) throw new Error('一条龙任务重复')
  const bom = contents.startsWith('\uFEFF') ? '\uFEFF' : ''
  let updated = contents.slice(bom.length)
  if (requested.some((task, index) => task.id !== tasks[index].id)) {
    updated = applyEdits(updated, modify(updated, ['TaskOrder'], requested.map(task => task.id), {}))
  }
  for (const task of requested) {
    if (task.enabled !== known.get(task.id)?.enabled) {
      updated = applyEdits(updated, modify(updated, ['TaskEnabledList', task.id], task.enabled, {}))
    }
  }
  return bom + updated
}
