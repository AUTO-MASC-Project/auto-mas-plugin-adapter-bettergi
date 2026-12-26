import { adapterFeature } from '@auto-mas/plugin-sdk/server/adapters'
import type { Environment } from '@auto-mas/plugin-sdk/server/environment'
import { text, ui, type FeatureRuntime } from '@auto-mas/plugin-sdk/server/features'
import { readNativeConfigurationFile, registerNativeConfiguration } from '@auto-mas/plugin-sdk/server/native-config'
import type { ScriptManager } from '@auto-mas/plugin-sdk/server/script-manager'
import type { Input } from '@auto-mas/plugin-sdk/server/ui'
import { bettergi, betterGiNativeConfiguration } from './lib/game-plugins/bettergi.ts'
import { betterGiKind, betterGiProvider } from './lib/game-plugins/bettergi-program.ts'
import { configureAccountStorage } from './lib/game-plugins/bettergi-account.ts'
import { betterGiQueueForm, updateBetterGiQueue } from './lib/game-plugins/bettergi-queue.ts'

export default function createFeature({ dataDir }: FeatureRuntime) {
  configureAccountStorage(dataDir)
  return adapterFeature(bettergi, { icon: new URL('./assets/bettergi.png', import.meta.url), apply(ctx) {
    registerNativeConfiguration(ctx, dataDir, bettergi.id, betterGiNativeConfiguration, updateBetterGiQueue)
    ctx.inject(['mas.environment'], scope => {
      const environment = scope.get('mas.environment') as Environment
      scope.effect(() => environment.installations.register(betterGiKind, betterGiProvider))
    })
    ctx.inject(['mas.ui', 'mas.scripts'], scope => {
      const scripts = scope.get('mas.scripts') as ScriptManager
      const registry = ui(scope)
      registry.formSource(scope, 'bettergi.queue', { kind: 'form', load: async input => {
        const script = scripts.get(text(input, 'scriptId', '托管 ID'))
        if (!script || script.adapter !== bettergi.id) throw new Error('未找到对应 BetterGI 托管')
        const source = await betterGiNativeConfiguration(script.adapterConfig as Input ?? {}, input,
          script.installationId ? scripts.installation(script.installationId) : undefined)
        return betterGiQueueForm(await readNativeConfigurationFile(source), source.file)
      } })
    })
  } })
}
