import { join } from 'node:path'
import { fileVersion, releaseUpdater, type InstallationProvider, type InstallationSnapshot } from '@auto-mas/plugin-sdk/server/environment'
import type { Input } from '@auto-mas/plugin-sdk/server/ui'
import { assertWindowsProgramIdle, existingPath } from '@auto-mas/plugin-sdk/server/native-program'

/** BetterGI 的脚本程序类型。 */
export const betterGiKind = 'bettergi'
const executable = 'BetterGI.exe'

type Folder = Pick<InstallationSnapshot, 'path'>

/** The program and folder of the selected script program. */
export async function betterGiProgram(installation: Folder | undefined) {
  if (!installation?.path) throw new Error('请选择 BetterGI（在「脚本程序」页登记）')
  const command = await existingPath(join(installation.path, executable), executable)
  return { command, installRoot: installation.path }
}

/** The script configuration with the program paths the launch reads. */
export async function withProgram(config: Input, installation: Folder | undefined): Promise<Input> {
  return { ...config, ...await betterGiProgram(installation) }
}

const mirrorchyan = { rid: 'BGI' }
const github = { repository: 'babalae/better-genshin-impact', asset: (name: string) => /^BetterGI_v.+\.7z$/iu.test(name) }

export const betterGiProvider: InstallationProvider = {
  label: 'BetterGI', pathKind: 'directory', pathHint: '选择含 BetterGI.exe 的目录。',
  async inspect(path) {
    return { name: 'BetterGI', version: await fileVersion(await existingPath(join(path, executable), executable)) }
  },
  catalog: [{ id: 'bettergi', label: 'BetterGI', description: '原神自动化', mirrorchyan, github }],
  updater: releaseUpdater({
    mirrorchyan: () => mirrorchyan,
    github: () => github,
    preserve: ['User', 'log', 'Cache', 'Repos', 'WebView2Data'],
    requires: [executable],
    async install(installation, artifact, context) {
      await assertWindowsProgramIdle(join(installation.path, executable), context.signal)
      await context.installArchive(artifact.file, artifact.type)
    },
  }),
}
