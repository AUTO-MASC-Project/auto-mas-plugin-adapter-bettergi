import type { InstallationSnapshot } from '@auto-mas/plugin-sdk/server/environment'
import { readNativeConfigurationFile } from '@auto-mas/plugin-sdk/server/native-config'
import type { PlanBody, PlanImporter, PlanSlot } from '@auto-mas/plugin-sdk/server/plans'
import { profileOption } from '@auto-mas/plugin-sdk/server/profile-options'
import type { Input } from '@auto-mas/plugin-sdk/server/ui'
import { builtinTasks, leyLineCountries, leyLineTypes, overrideFieldKey } from './bettergi-account.ts'
import { legacyWeeklyPlans } from './bettergi-plan.ts'
import { settings, settingTextLength, validSetting } from './bettergi-queue.ts'

/** OneDragon profile day names, indexed like GameDay.weekday (0 = Sunday). */
const profileDays = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']
const leyLineTask = '自动地脉花'
const record = (value: unknown): Input => value && typeof value === 'object' && !Array.isArray(value) ? value as Input : {}
const name = (value: unknown) => typeof value === 'string' && value.trim() && value.length <= settingTextLength && !/[\u0000-\u001f]/u.test(value)
  ? value.trim() : ''
const reward = (value: unknown) => validSetting(settings.SundayEverySelectedValue, value) ? value as string : ''
const choice = (list: readonly string[], value: unknown) => list.includes(value as string) ? value as string : ''

function accountDisabled(config: Input): string[] {
  let list: unknown = config.disabledTasks
  if (typeof list === 'string') { try { list = JSON.parse(list || '[]') } catch { list = [] } }
  return Array.isArray(list) ? list.filter((task): task is string => builtinTasks.includes(task)) : []
}

/**
 * Reads a OneDragon profile's weekly domain table and per-day ley line settings into a weekly plan over the account's
 * fields, resolved the way BetterGI resolves them (OneDragonFlowConfig.GetDomainConfig / GetLeyLineConfigForToday):
 * an empty day cell falls back to the profile's own value.
 */
export function profileWeeklyPlan(profile: Input, current: Input): PlanBody {
  const domainKey = overrideFieldKey('DomainName'), partyKey = overrideFieldKey('PartyName'), rewardKey = overrideFieldKey('SundayEverySelectedValue')
  const weekly = profile.WeeklyDomainEnabled === true
  const base: Input = {}
  const domain = name(profile.DomainName), party = name(profile.PartyName)
  const baseReward = reward(weekly ? profile.SundayWeeklySelectedValue : profile.SundayEverySelectedValue)
  if (domain) base[domainKey] = domain
  if (party) base[partyKey] = party
  if (baseReward && baseReward !== '0') base[rewardKey] = baseReward
  const runs = profileDays.map(day => profile[`LeyLineRun${day}`] !== false)
  const limited = runs.some(run => !run) && runs.some(run => run)
  const disabled = accountDisabled(record(current))
  const days: Record<string, PlanSlot> = {}
  profileDays.forEach((day, weekday) => {
    const account: Input = {}
    const set = (key: string, value: string) => { if (value && value !== base[key]) account[key] = value }
    if (weekly) {
      set(domainKey, name(profile[`${day}DomainName`]))
      set(partyKey, name(profile[`${day}PartyName`]))
      const value = reward(profile[`${day}SelectedValue`])
      if (value && value !== '0') set(rewardKey, value)
    }
    set('leyLineOutcropType', choice(leyLineTypes, profile[`LeyLine${day}Type`]))
    set('leyLineCountry', choice(leyLineCountries, profile[`LeyLine${day}Country`]))
    if (limited && !runs[weekday]) account.disabledTasks = builtinTasks.filter(task => task === leyLineTask || disabled.includes(task))
    if (Object.keys(account).length) days[String(weekday)] = { account }
  })
  return { cycle: { kind: 'weekly' }, base: Object.keys(base).length ? { account: base } : {}, days, dates: {} }
}

/**
 * Original AUTO-MAS accounts (docs/contracts/plans.md §2.9): an execution plan that used the weekly tables becomes the
 * same weekly plan the importer creates. The account keeps the plan as it was; runs ask to remove the tables.
 */
export function betterGiPlanFromLegacy(legacy: { type: string; config: Input }, scope: 'plan' | 'account'): PlanBody | undefined {
  if (scope !== 'account' || !/^BetterGI(?:User)?Config$/iu.test(legacy.type)) return undefined
  const plan = record(record(legacy.config).OneDragon).Plan
  if (typeof plan !== 'string' || !plan.trim() || plan.length > 200_000) return undefined
  try { return { ...executionWeeklyPlan(plan), description: '由原版执行计划的按星期秘境与地脉花转换。' } } catch { return undefined }
}

/** Old execution plans with weekly domain / ley line tables become one flat execution plan per weekday. */
export function executionWeeklyPlan(plan: unknown): PlanBody {
  if (typeof plan !== 'string' || !plan.trim()) throw new Error('这个账号没有填写执行计划')
  const days = legacyWeeklyPlans(plan)
  if (!days) throw new Error('执行计划里没有按星期的秘境或地脉花设置，不需要导入')
  return { cycle: { kind: 'weekly' }, base: {}, days: Object.fromEntries(Object.entries(days).map(([day, json]) => [day, { account: { executionPlan: json } }])), dates: {} }
}

type ProfileSource = (config: Input, input: Input, installation: InstallationSnapshot | undefined) => Promise<{ root: string; directory: string; file: string }>

/** `profileSource` locates the chosen OneDragon profile of the script's BetterGI install. */
export const betterGiImporters = (profileSource: ProfileSource): PlanImporter[] => [{
  id: 'bettergi.onedragon-weekly',
  label: '从一条龙档案导入每周秘境与地脉花',
  description: '读取 BetterGI 一条龙档案里周一至周日的秘境、队伍、奖励，以及地脉花每天是否运行和当天的类型、地区。'
    + '不运行地脉花的日子会在本账号跳过的任务里加上自动地脉花。MASuzuran 运行时不再使用档案自带的每周设置。',
  fields: [profileOption('profile', '一条龙档案', 'bettergi.profiles', 'scriptId', true)],
  async read({ script, account, input }) {
    const source = await profileSource(record(script.adapterConfig), input, script.installation)
    let profile: unknown
    try { profile = JSON.parse((await readNativeConfigurationFile(source)).replace(/^\uFEFF/u, '')) } catch (error) {
      if (error instanceof SyntaxError) throw new Error('BetterGI 一条龙档案不是有效的 JSON')
      throw error
    }
    return { name: `${source.file.replace(/\.json$/u, '')} 每周计划`, ...profileWeeklyPlan(record(profile), record(account?.accountConfig)) }
  },
}, {
  id: 'bettergi.execution-weekly',
  label: '从执行计划导入按星期的秘境与地脉花',
  description: '把账号执行计划里旧的每周秘境、每周地脉花设置展开成每天一份执行计划。导入后请把计划绑定到这个账号。',
  async read({ account }) {
    if (!account) throw new Error('请选择要导入执行计划的账号')
    return { name: `${account.name} 执行计划`, ...executionWeeklyPlan(record(account.accountConfig).executionPlan) }
  },
}]
