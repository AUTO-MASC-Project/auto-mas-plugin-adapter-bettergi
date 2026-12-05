import { join } from 'node:path'
import { textList, type AdapterSpec } from '@auto-mas/plugin-sdk/server/adapters'
import type { Input } from '@auto-mas/plugin-sdk/server/ui'
import { configName, executableField, existingPath, nativeAdapter, optionalText, prepareExecutable, requiredText, windowsOnly } from '../../shared/game-plugins/native.ts'
import { readNativeConfigurationFile } from '../../shared/game-plugins/native-config.ts'
import { profileOption, profilesIn } from '../../shared/game-plugins/profile-options.ts'

const betterGiProgram = (input: Input) => prepareExecutable(input, 'BetterGI.exe', ['bettergi.exe'])
const profilesDirectory = (path: string) => join(path, 'User', 'OneDragon')

export async function betterGiProfiles(input: Input) { return profilesIn(profilesDirectory((await betterGiProgram(input)).installRoot)) }

async function groupOptions(root: string) {
  const directory = join(root, 'User', 'ScriptGroup')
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

export async function betterGiGroups(input: Input) {
  return groupOptions((await betterGiProgram(input)).installRoot)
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
      success: /一条龙和配置组任务结束|→\s*任务结束\s*$/u,
      failure: /传入的配置组名称不存在|需要执行的配置组为空|执行脚本时发生异常|取消执行配置组|任务启动失败/u,
    } }
  }
  const profile = configName(optionalText(account, 'profile') || optionalText(config, 'profile'), '一条龙配置')
  // Upstream silently uses its selected profile if a supplied name is missing.
  await existingPath(join(profilesDirectory(cwd), `${profile}.json`), 'BetterGI 一条龙配置文件')
  return { command, cwd, args: ['startOneDragon', profile], logs: { ...logs, success: /一条龙和配置组任务结束/u } }
}

function betterGiAccountTags(config: Input, account: Input) {
  const groups = textList(account.groups)
  if (groups.length) return groups.map(name => ({ text: `配置组：${name}`, tone: 'primary' as const }))
  const profile = optionalText(account, 'profile') || optionalText(config, 'profile')
  return profile ? [{ text: `一条龙：${profile}`, tone: 'primary' as const }] : []
}

export const bettergi: AdapterSpec & { accountTags: typeof betterGiAccountTags } = {
  id: 'bettergi', title: '原神 · BetterGI 原生一条龙', group: '游戏专项', supports: windowsOnly,
  description: '调用 BetterGI 0.45.3 以上的命名一条龙入口。请在 BetterGI 中设置任务及结束后退出。',
  scriptFields: [executableField('BetterGI.exe'), profileOption('profile', '默认一条龙配置名称', 'bettergi.profiles', 'command', true)],
  accountFields: [
    profileOption('profile', '一条龙配置名称覆盖（可选）', 'bettergi.profiles', 'scriptId'),
    { key: 'groups', kind: 'multiselect', label: '配置组（可选）', source: 'bettergi.groups', sourceBy: 'scriptId',
      hint: '依照列表顺序交给支持 --startGroups 的 BetterGI。留空时运行一条龙配置。' },
  ],
  accountTags: betterGiAccountTags,
  prepare: async input => {
    const paths = await betterGiProgram(input)
    const config = { ...paths, profile: requiredText(input, 'profile', '一条龙配置名称') }
    await betterGiLaunch(config, {})
    return config
  },
  validateRun: async script => {
    const launch = await betterGiLaunch(script.adapterConfig as Input ?? {}, script.accountConfig as Input ?? {})
    await existingPath(launch.command, 'BetterGI.exe')
  },
  run: nativeAdapter(betterGiLaunch),
}
