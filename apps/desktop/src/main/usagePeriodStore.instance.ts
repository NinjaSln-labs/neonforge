// UsagePeriodStore 单例（main userData/config/usage-periods.json）。
import { app } from 'electron'
import path from 'node:path'
import { UsagePeriodStore } from './usagePeriodStore.js'

let store: UsagePeriodStore | null = null

export function getUsagePeriodStore(): UsagePeriodStore {
  if (!store) {
    store = new UsagePeriodStore(path.join(app.getPath('userData'), 'config', 'usage-periods.json'))
  }
  return store
}
