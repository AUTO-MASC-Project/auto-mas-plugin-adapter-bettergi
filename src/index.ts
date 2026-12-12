import { fileURLToPath } from 'node:url'
import { adapterFeature } from '@auto-mas/plugin-sdk/server/adapters'
import { text, ui, type FeatureRuntime } from '@auto-mas/plugin-sdk/server/features'
import type { ScriptManager } from '@auto-mas/plugin-sdk/server/script-manager'
import type { Input } from '@auto-mas/plugin-sdk/server/ui'
import { bettergi, betterGiGroups, betterGiNativeConfiguration, betterGiProfiles } from './lib/game-plugins/bettergi.ts'
import { configureAccountStorage } from './lib/game-plugins/bettergi-account.ts'
import { readBetterGiQueue, updateBetterGiQueue } from './lib/game-plugins/bettergi-queue.ts'
import { readNativeConfigurationFile, registerNativeConfiguration } from './shared/game-plugins/native-config.ts'
import { scopedProfileOptions } from './shared/game-plugins/profile-options.ts'

export default function createFeature({ dataDir }: FeatureRuntime) {
  configureAccountStorage(dataDir)
  return adapterFeature(bettergi, { icon: new URL('./assets/bettergi.png', import.meta.url), apply(ctx) {
    scopedProfileOptions(ctx, bettergi.id, 'bettergi.profiles', betterGiProfiles)
    scopedProfileOptions(ctx, bettergi.id, 'bettergi.groups', betterGiGroups)
    registerNativeConfiguration(ctx, dataDir, bettergi.id, betterGiNativeConfiguration, updateBetterGiQueue)
    ctx.inject(['mas.ui', 'mas.scripts'], scope => {
      const scripts = scope.get('mas.scripts') as ScriptManager
      const registry = ui(scope)
      registry.client(scope, 'builtin:field.bettergi-queue', {
        root: fileURLToPath(new URL('./client/', import.meta.url)), entry: 'bettergi-queue.js',
      })
      registry.scope(scope, undefined, {
        'bettergi.queue.read': async input => {
          const script = scripts.get(text(input, 'scriptId', '托管 ID'))
          if (!script || script.adapter !== bettergi.id) throw new Error('未找到对应 BetterGI 托管')
          const source = await betterGiNativeConfiguration(script.adapterConfig as Input ?? {}, input)
          return readBetterGiQueue(await readNativeConfigurationFile(source), source.file)
        },
      })
    })
  } })
}
