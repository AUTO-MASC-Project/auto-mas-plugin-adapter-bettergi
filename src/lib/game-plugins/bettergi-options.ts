import { readdir, readFile } from 'node:fs/promises'
import { extname, join } from 'node:path'
import type { FieldOption } from '@auto-mas/plugin-sdk/server/fields'

/** BetterGI's fixed strategy name for "match the strategy to the party" (CombatStrategyResolver.AutoSelectName). */
export const autoStrategyName = '根据队伍自动选择'
const comboStrategyName = '自动连招（实验）'
const domainTypes = new Set(['BlessDomain', 'ForgeryDomain', 'MasteryDomain'])

export const domainCatalogFile = (root: string) => join(root, 'GameTask', 'AutoTrackPath', 'Assets', 'tp.json')
const fightDirectory = (root: string) => join(root, 'User', 'AutoFight')
const macroDirectory = (root: string) => join(root, 'User', 'KeyMouseScript')

const record = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined

/** Domain names the way BetterGI lists them (MapLazyAssets): Teyvat points of the three domain types, grouped by country. */
export function domainOptions(contents: string): FieldOption[] {
  let document: unknown
  try { document = JSON.parse(contents.replace(/^\uFEFF/u, '')) } catch { throw new Error('BetterGI 传送点数据 tp.json 不是有效的 JSON') }
  const scenes = record(document)?.data
  if (!Array.isArray(scenes)) throw new Error('BetterGI 传送点数据 tp.json 缺少 data')
  const teyvat = scenes.map(record).find(scene => scene?.mapName === 'Teyvat')
  if (!teyvat || !Array.isArray(teyvat.points)) throw new Error('BetterGI 传送点数据 tp.json 缺少提瓦特的传送点')
  const options = new Map<string, FieldOption>()
  for (const point of teyvat.points.map(record)) {
    const name = point?.name
    if (!point || typeof point.type !== 'string' || !domainTypes.has(point.type) || typeof name !== 'string' || !name.trim() || options.has(name)) continue
    const country = typeof point.country === 'string' && point.country.trim() ? point.country : undefined
    options.set(name, { label: name, value: name, ...(country && { group: country }) })
  }
  return [...options.values()]
}

export async function betterGiDomains(root: string) {
  return domainOptions(await readFile(domainCatalogFile(root), 'utf8'))
}

export const bossDirectory = (root: string) => join(root, 'GameTask', 'AutoBoss', 'Assets', 'Pathing')

/**
 * Bosses BetterGI can fight: every one has a route file named `<boss>前往.json` or `<boss>键鼠前往.json`. Routes back after a
 * fight (`<boss>战斗后快速前往.json`) and teleport helpers are not bosses.
 */
export async function betterGiBosses(root: string): Promise<FieldOption[]> {
  const files = await readdir(bossDirectory(root))
  const names = new Set(files.flatMap(file => /^(?!.*战斗后快速前往\.json$)(.+?)(?:键鼠)?前往\.json$/u.exec(file)?.[1] ?? []))
  if (!names.size) throw new Error('BetterGI 安装目录中没有可识别的首领路线文件')
  return [...names].map(name => ({ label: name, value: name })).sort(byLabel)
}

type Scan = { directories: string[]; files: string[][] }

/** Relative paths (as segments) of files under `root` with one of `extensions`, skipping links like BetterGI does. */
async function scan(root: string, extensions: string[]): Promise<Scan> {
  const result: Scan = { directories: [], files: [] }
  async function visit(segments: string[]) {
    const directory = join(root, ...segments)
    const entries = await readdir(directory, { withFileTypes: true }).catch(error => {
      if (['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM'].includes(error.code)) return undefined
      throw error
    })
    if (!entries) return
    result.directories.push(directory)
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue
      if (entry.isDirectory()) await visit([...segments, entry.name])
      else if (entry.isFile() && extensions.includes(extname(entry.name).toLowerCase())) result.files.push([...segments, entry.name])
    }
  }
  await visit([])
  return result
}

const strategyRoots = (root: string) => [fightDirectory(root), macroDirectory(root)]

/** Directories whose listing decides the strategy options. */
export async function strategyWatch(root: string) {
  const [fight, macro] = await Promise.all(strategyRoots(root).map(directory => scan(directory, [])))
  return [...strategyRoots(root), ...fight.directories, ...macro.directories]
}

const display = (segments: string[]) => segments.join(' / ')
const withoutExtension = (name: string) => name.slice(0, -extname(name).length)
const byLabel = (a: FieldOption, b: FieldOption) => a.label.localeCompare(b.label)

/**
 * Strategy names BetterGI's picker offers for a boss / domain fight (CombatStrategyCatalog, kinds WithoutCombo), as the
 * canonical names CombatStrategyResolver writes back: text / JSON strategies in User/AutoFight, "auto:" match scopes for
 * folders that hold text strategies, and "keymouse:" recordings in User/KeyMouseScript. The root match scope is the
 * fixed name `autoStrategyName`, which callers offer as a static option.
 */
export async function betterGiStrategies(root: string): Promise<FieldOption[]> {
  const [fight, macro] = await Promise.all([scan(fightDirectory(root), ['.txt', '.json']), scan(macroDirectory(root), ['.json'])])
  const present = new Set(fight.files.map(segments => segments.join('\\').toLowerCase()))
  const files: FieldOption[] = []
  const scopes = new Map<string, FieldOption>()
  for (const segments of fight.files) {
    const relative = segments.join('\\')
    const name = withoutExtension(relative)
    const text = extname(relative).toLowerCase() === '.txt'
    const keepExtension = name === autoStrategyName || name === comboStrategyName || ['.txt', '.json'].includes(extname(name).toLowerCase())
      || text && present.has(`${name}.json`.toLowerCase())
    files.push({ label: keepExtension ? display(segments) : display([...segments.slice(0, -1), withoutExtension(segments.at(-1)!)]), value: keepExtension ? relative : name, group: '战斗策略' })
    if (!text) continue
    for (let depth = 1; depth < segments.length; depth++) {
      const folder = segments.slice(0, depth)
      const value = `auto:${folder.join('\\')}`
      if (!scopes.has(value.toLowerCase())) scopes.set(value.toLowerCase(), { label: `按队伍匹配 · ${display(folder)}`, value, group: '按队伍匹配' })
    }
  }
  const macros = macro.files.map((segments): FieldOption => {
    const relative = segments.join('\\')
    const name = withoutExtension(relative)
    return { label: display([...segments.slice(0, -1), withoutExtension(segments.at(-1)!)]), value: `keymouse:${extname(name).toLowerCase() === '.json' ? relative : name}`, group: '键鼠录制' }
  })
  return [...[...scopes.values()].sort(byLabel), ...files.sort(byLabel), ...macros.sort(byLabel)]
}
