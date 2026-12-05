import { adapterFeature } from '@auto-mas/plugin-sdk/server/adapters'
import { bettergi, betterGiGroups, betterGiProfiles } from './lib/game-plugins/bettergi.ts'
import { scopedProfileOptions } from './shared/game-plugins/profile-options.ts'

export default function createFeature() {
  return adapterFeature(bettergi, { icon: new URL('./assets/bettergi.png', import.meta.url), apply(ctx) {
    scopedProfileOptions(ctx, bettergi.id, 'bettergi.profiles', betterGiProfiles)
    scopedProfileOptions(ctx, bettergi.id, 'bettergi.groups', betterGiGroups)
  } })
}
