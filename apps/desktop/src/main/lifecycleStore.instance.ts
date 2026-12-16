// LifecycleStore 单例（main userData/workspace/lifecycle.json；ADR-027）。
import { app } from 'electron'
import path from 'node:path'
import { LifecycleStore } from './lifecycleStore.js'

let store: LifecycleStore | null = null

export function getLifecycleStore(): LifecycleStore {
  if (!store) {
    store = new LifecycleStore(path.join(app.getPath('userData'), 'workspace', 'lifecycle.json'))
  }
  return store
}
