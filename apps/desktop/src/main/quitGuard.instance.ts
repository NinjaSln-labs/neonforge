// QuitGuard 单例（ADR-027）：main.ts 与 ipc.ts 共用同一个守卫实例（bypass/awaiting 状态必须在两处一致）。
// 通知器（`lifecycle:quit-requested` 推送）由 ipc.ts 在 registerIpc 时注册——IPC 契约护栏测试
// 只扫描 ipc.ts 的 .send()，通道必须在那个文件里可见。
import { app } from 'electron'
import { QuitGuard } from './quitGuard.js'
import { getChangeSetService } from './changeSetService.instance.js'
import { getLifecycleStore } from './lifecycleStore.instance.js'
import { TEST_HOOKS } from './testHooks.js'

let guard: QuitGuard | null = null

export function getQuitGuard(): QuitGuard {
  if (!guard) {
    guard = new QuitGuard({
      pendingUnreviewed: () => getChangeSetService().pendingCount(),
      testUserData: TEST_HOOKS.testUserData !== undefined,
      quitApp: () => {
        app.quit()
      },
      markCleanExit: () => getLifecycleStore().markCleanExit(),
    })
  }
  return guard
}
