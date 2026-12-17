import { randomInt, randomUUID } from 'node:crypto'
import { realpath, stat } from 'node:fs/promises'
import { isAbsolute, join, relative, sep } from 'node:path'
import type { Input } from '@auto-mas/plugin-sdk/server/ui'
import { resourceJson } from './bettergi-account.ts'

export const combatTasks = ['自动秘境', '自动地脉花', '自动幽境危战', '自动首领讨伐'] as const
export type CombatTask = typeof combatTasks[number]
export const executionGroup = 'MAS一条龙'
export const executionScript = 'MASOneDragon'
export const builtinStrategy = '根据队伍自动选择'
const resinKeys = ['specifyResinUse', 'originalResinUseCount', 'condensedResinUseCount', 'transientResinUseCount', 'fragileResinUseCount', 'resinPriorityList']
const settingKeys: Record<CombatTask, ReadonlySet<string>> = {
  自动秘境: new Set(['partyName', 'domainName', 'sundaySelectedValue', 'autoArtifactSalvage', 'maxArtifactStar',
    'rewardRecognitionEnabled', ...resinKeys, 'combatStrategyPath', 'domainRoundNum']),
  自动地脉花: new Set(['isResinExhaustionMode', 'openModeCountMin', 'count', 'country', 'leyLineOutcropType', 'team', 'timeout',
    'useFragileResin', 'useTransientResin', 'friendshipTeam', 'combatStrategyPath']),
  自动幽境危战: new Set(['bossNum', 'fightTeamName', 'strategyName', 'autoArtifactSalvage', ...resinKeys, 'combatStrategyPath']),
  自动首领讨伐: new Set(['bossName', 'teamName', 'strategyName', 'specifyRunCount', 'runCount', 'useTransientResin', 'useFragileResin',
    'rviveRetryCount', 'returnToStatueAfterEachRound', 'rewardRecognitionEnabled', 'timeout']),
}

export type PlanStep = { uid: string; name: string; enabled: boolean; settings: Record<string, any> }
const record = (value: unknown): value is Record<string, any> => !!value && typeof value === 'object' && !Array.isArray(value)
const clean = (value: unknown) => typeof value === 'string' ? value.trim() : typeof value === 'number' ? String(value) : ''

/** `自动秘境-副本A` and `自动秘境` are both instances of the same task. */
export function baseTask(name: string): CombatTask | undefined {
  name = name.trim()
  return combatTasks.find(task => name === task || name.startsWith(`${task}-`))
}

export function parsePlan(raw: unknown): PlanStep[] {
  let data: unknown = raw
  if (typeof raw === 'string') { try { data = JSON.parse(raw) } catch { return [] } }
  if (record(data) && Array.isArray(data.steps)) data = data.steps
  if (!Array.isArray(data)) return []
  const steps: PlanStep[] = []
  for (const item of data) {
    if (!record(item)) continue
    const name = clean(item.name)
    const base = baseTask(name)
    if (!name || !base) continue
    const allowed = settingKeys[base]
    const settings = record(item.settings) ? Object.fromEntries(Object.entries(item.settings).filter(([key]) => allowed.has(key)
      || key === 'masTeamOverride' || key === 'masStrategyOverride')) : {}
    steps.push({ uid: clean(item.uid) || randomUUID().replaceAll('-', ''), name, enabled: item.enabled !== false, settings })
  }
  return steps
}

export type Team = { name: string; strategy: string; enabled: boolean; scenes: Record<string, any[]> }
export function parseTeams(raw: unknown): Team[] {
  let list: unknown = raw
  if (typeof raw === 'string') { try { list = JSON.parse(raw) } catch { return [] } }
  if (!Array.isArray(list)) return []
  return list.flatMap(item => {
    if (!record(item)) return []
    const name = clean(item.name)
    if (!name) return []
    const scenes = record(item.scenes) ? item.scenes as Record<string, any[]> : {}
    return [{ name, strategy: clean(item.strategy), enabled: item.enabled !== false, scenes }]
  })
}

const asRecord = (value: unknown): Record<string, any> => record(value) ? value : {}
const flag = (value: unknown) => value === true || value === 'true' ? true : value === false || value === 'false' ? false : undefined
const filled = (...values: unknown[]) => values.find(value => value !== undefined && value !== null && value !== '')
/** Row keys of the old weekly tables, indexed like GameDay.weekday. */
const legacyDays = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']

/**
 * Turns an old execution plan whose domain and ley line steps carried `weeklyDomain` / `weeklyLeyLine` tables into one
 * flat plan per weekday ('0' = Sunday), resolved the way the old execution script did: the day's row, then the table's
 * `default` row, then the step's own setting; a weekly step runs only on days whose row has `run` on. Returns undefined
 * when no step used a weekly table.
 */
export function legacyWeeklyPlans(raw: unknown): Record<string, string> | undefined {
  let data: unknown = raw
  if (typeof raw === 'string') { try { data = JSON.parse(raw) } catch { throw new Error('执行计划不是有效的 JSON') } }
  const wrapper = record(data) ? data : undefined
  const list = wrapper ? wrapper.steps : data
  if (!Array.isArray(list)) throw new Error('执行计划需要包含 steps 数组')
  const weeklyDomain = (step: Record<string, any>) => flag(step.weeklyDomainEnabled) !== false && record(step.weeklyDomain)
  const weeklyLeyLine = (step: Record<string, any>) => flag(step.leyLineDailyEnabled) === false && record(step.weeklyLeyLine)
  const settingsOf = (item: unknown) => asRecord(asRecord(item).settings)
  if (!list.some(item => weeklyDomain(settingsOf(item)) || weeklyLeyLine(settingsOf(item)))) return undefined
  const legacyKeys = ['weeklyDomainEnabled', 'weeklyDomain', 'leyLineDailyEnabled', 'weeklyLeyLine']
  const days: Record<string, string> = {}
  legacyDays.forEach((day, weekday) => {
    const steps = list.map(item => {
      if (!record(item)) return item
      const old = settingsOf(item)
      const settings: Record<string, any> = Object.fromEntries(Object.entries(old).filter(([key]) => !legacyKeys.includes(key)))
      let enabled = item.enabled
      const base = baseTask(clean(item.name))
      const table = base === '自动秘境' && weeklyDomain(old) ? old.weeklyDomain : base === '自动地脉花' && weeklyLeyLine(old) ? old.weeklyLeyLine : undefined
      if (table) {
        const row = asRecord(table[day]), fallback = asRecord(table.default)
        const pick = (column: string, key: string) => {
          const value = filled(row[column], fallback[column], old[key])
          if (value === undefined) delete settings[key]
          else settings[key] = value
        }
        if (flag(row.run) !== true) enabled = false
        if (base === '自动秘境') {
          for (const [column, key] of [['domainName', 'domainName'], ['partyName', 'partyName'], ['reward', 'sundaySelectedValue'], ['strategy', 'combatStrategyPath']]) pick(column, key)
        } else {
          for (const [column, key] of [['country', 'country'], ['type', 'leyLineOutcropType'], ['team', 'team'], ['strategy', 'combatStrategyPath']]) pick(column, key)
        }
      }
      return { ...item, enabled, settings }
    })
    days[String(weekday)] = JSON.stringify(wrapper ? { ...wrapper, steps } : { version: 1, steps })
  })
  return days
}

/** Whether an execution plan still relies on the removed weekly domain / ley line tables. */
export function usesWeeklyTables(raw: unknown): boolean {
  try { return legacyWeeklyPlans(raw) !== undefined } catch { return false }
}

function leylineTarget(settings: Record<string, any>) {
  const country = clean(settings.country), type = clean(settings.leyLineOutcropType)
  return country && type ? { country, type } : undefined
}

function sceneHit(scene: string, condition: Record<string, any>, target: Record<string, string>) {
  if (scene === 'domain') return !!clean(condition.domain) && clean(condition.domain) === target.domain
  if (scene === 'leyline') return clean(condition.country) === target.country && clean(condition.type) === target.type
  return !!clean(condition.boss) && clean(condition.boss) === target.boss
}

/** Fills the highest-priority team and strategy overrides that the execution script reads. Returns how many steps were matched. */
export function applyTeams(steps: PlanStep[], teams: Team[], pick = (count: number) => randomInt(count)) {
  let matched = 0
  for (const step of steps) {
    const base = baseTask(step.name)
    const scene = base === '自动秘境' ? 'domain' : base === '自动地脉花' ? 'leyline' : base === '自动首领讨伐' ? 'boss' : undefined
    if (!scene) continue
    const target: Record<string, string> | undefined = scene === 'domain'
      ? (clean(step.settings.domainName) ? { domain: clean(step.settings.domainName) } : undefined)
      : scene === 'leyline' ? leylineTarget(step.settings)
        : clean(step.settings.bossName) ? { boss: clean(step.settings.bossName) } : undefined
    if (!target) continue
    const hits = teams.filter(team => team.enabled && Array.isArray(team.scenes[scene])
      && team.scenes[scene].some(condition => record(condition) && sceneHit(scene, condition, target)))
    if (!hits.length) continue
    const chosen = hits[pick(hits.length)]
    step.settings.masTeamOverride = chosen.name
    if (chosen.strategy) step.settings.masStrategyOverride = chosen.strategy
    else delete step.settings.masStrategyOverride
    matched++
  }
  return matched
}

/** Steps the execution layer takes over: enabled, a combat task, and not switched off for the account. */
export function combatSteps(steps: PlanStep[], skipped: readonly string[]) {
  const seen = new Set<string>()
  return steps.filter(step => {
    const base = baseTask(step.name)
    if (!base || !step.enabled || skipped.includes(base) || seen.has(step.uid)) return false
    seen.add(step.uid)
    return true
  })
}

// Strategy files live in User/AutoFight. Paths are only trusted when they stay inside that directory.
async function strategyFile(root: string, name: string): Promise<string | undefined> {
  const text = name.trim().replaceAll('\\', '/')
  if (!text || text === builtinStrategy || text.startsWith('//')) return undefined
  const base = await realpath(join(root, 'User', 'AutoFight')).catch(() => undefined)
  if (!base) return undefined
  const rel = isAbsolute(text) ? relative(base, text) : text
  if (!rel || rel.split(/[\\/]/u).includes('..') || isAbsolute(rel)) return undefined
  for (const suffix of ['.json', '.txt', '']) {
    if (!suffix && !/\.(?:json|txt)$/iu.test(rel)) continue
    const candidate: string | undefined = await realpath(join(base, `${rel}${suffix}`)).catch(() => undefined)
    if (candidate && (candidate === base || candidate.startsWith(base + sep)) && (await stat(candidate)).isFile()) return candidate
  }
  return undefined
}

export async function strategyExists(root: string, name: string) {
  return !name.trim() || name.trim() === builtinStrategy || !!await strategyFile(root, name)
}

/** The leyline task takes a name relative to User/AutoFight without extension; the others take a real path. */
export async function resolveStrategyPath(root: string, name: string) { return strategyFile(root, name) }
export async function resolveStrategyName(root: string, name: string) {
  const path = await strategyFile(root, name)
  if (!path) return undefined
  const base = await realpath(join(root, 'User', 'AutoFight'))
  return relative(base, path).replaceAll('\\', '/').replace(/\.(?:json|txt)$/iu, '')
}

/** Replaces invalid strategy names with the account's common strategy and turns valid ones into paths for the execution script. */
export async function normalizeStrategies(root: string, steps: PlanStep[], fallback: string) {
  const invalid = new Set<string>()
  const fallbackName = fallback && await strategyExists(root, fallback) ? fallback : builtinStrategy
  const walk = async (node: any, leyline: boolean) => {
    if (Array.isArray(node)) { for (const item of node) await walk(item, leyline); return }
    if (!record(node)) return
    for (const [key, value] of Object.entries(node)) {
      if (typeof value === 'string' && /strategy/iu.test(key)) {
        let name = value.trim()
        if (!name) continue
        if (!await strategyExists(root, name)) {
          invalid.add(name)
          if (key === 'masStrategyOverride') { node[key] = ''; continue }
          name = fallbackName
          node[key] = name
        }
        const resolved = leyline ? await resolveStrategyName(root, name) : await resolveStrategyPath(root, name)
        if (resolved) node[key] = resolved
      } else await walk(value, leyline)
    }
  }
  for (const step of steps) await walk(step.settings, baseTask(step.name) === '自动地脉花')
  return [...invalid]
}

export async function combatProject(steps: PlanStep[], defaultStrategyPath: string) {
  const template = await resourceJson(`${executionGroup}.json`)
  const project = { ...template.projects[0], folderName: executionScript }
  // The script runs inside BetterGI, which wraps nested settings as host objects, so the plan travels as a string.
  const payload: Input = { version: 1, steps }
  if (defaultStrategyPath) payload.defaultStrategyPath = defaultStrategyPath
  project.jsScriptSettingsObject = { plan: JSON.stringify(payload) }
  return { template, project }
}

