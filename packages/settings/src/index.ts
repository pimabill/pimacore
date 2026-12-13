/**
 * Tenant preferences and number series.
 *
 * @module @pimacore/settings
 */
export * from './operations'
export { settingsTables } from './schema'
export {
  createSettingsService,
  type SettingsInternal,
  type SettingsService,
  settings,
  settingsApi,
} from './service'
