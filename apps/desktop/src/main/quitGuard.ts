// Flow 8 退出确认守卫（ADR-027）：有未决改动（pending 变更项）时拦截关窗/退出，等用户确认。
//
// 为什么两条路径都拦：点 × 只触发窗口 close（Linux 上 close 后 window-all-closed 才 quit）——
// 只在 before-quit 拦已经来不及（窗口没了，确认层无处显示）；Cmd+Q/app.quit() 只触发 before-quit。
// 测试 userData（NF_TEST_USERDATA）下不拦：真机/性能探针收尾走 app.quit()，无人应答会挂死整条探针。
//
// 状态：bypass = 用户已点「关闭」→ 本次退出直接放行；awaiting = 已向渲染层发出确认请求（不重复弹）。
import type { Event } from 'electron'

export interface QuitGuardDeps {
  /** 未决（pending）变更项总数——每次询问时现取（不缓存） */
  pendingUnreviewed: () => number
  /** 测试 userData —— 永不拦截 */
  testUserData: boolean
  /** 放行后的真正退出动作 */
  quitApp: () => void
  /** 正常退出标记（下次启动不判崩溃） */
  markCleanExit: () => void
}

/** 是否需要拦截（纯判定） */
export function shouldInterceptQuit(input: {
  testUserData: boolean
  pendingUnreviewed: number
}): boolean {
  if (input.testUserData) return false
  return input.pendingUnreviewed > 0
}

export class QuitGuard {
  private bypass = false
  private awaiting = false
  /** 渲染层通知器——由 ipc.ts 注册（推送通道必须从 ipc.ts 发出：IPC 契约护栏测试
   *  只扫描 ipc.ts 的 .send()，从这里发送会让漂移护栏看不到通道 → 误报/漏报）。 */
  private notifyRenderer: ((pending: number) => void) | null = null

  constructor(private readonly deps: QuitGuardDeps) {}

  setRendererNotifier(fn: (pending: number) => void): void {
    this.notifyRenderer = fn
  }

  /** 当前这次退出是否会被拦截（main.ts 的子进程清理据此决定跑不跑——不能边弹确认边杀进程）。 */
  wouldIntercept(): boolean {
    if (this.bypass) return false
    return shouldInterceptQuit({
      testUserData: this.deps.testUserData,
      pendingUnreviewed: this.count(),
    })
  }

  private count(): number {
    try {
      return Math.max(0, Math.floor(this.deps.pendingUnreviewed()))
    } catch {
      return 0
    }
  }

  /** before-quit：需要确认 → preventDefault + 通知（每次退出尝试最多通知一次未决请求）。 */
  onBeforeQuit(event: Event): void {
    if (this.bypass || this.deps.testUserData) {
      this.deps.markCleanExit()
      return
    }
    const pending = this.count()
    if (pending <= 0) {
      this.deps.markCleanExit()
      return
    }
    event.preventDefault()
    this.requestConfirmation(pending)
  }

  /** 窗口 close：同上；用户取消后窗口保持打开。 */
  onWindowClose(event: Event): void {
    if (this.bypass || this.deps.testUserData) return
    const pending = this.count()
    if (pending <= 0) return
    event.preventDefault()
    this.requestConfirmation(pending)
  }

  private requestConfirmation(pending: number): void {
    if (this.awaiting) return
    this.awaiting = true
    // 无通知器（ipc 尚未注册/无窗口）时保守处理：不弹、不退出（由调用方 path 决定；
    // 通知器注册缺失属于接线错误——ipc.ts 在 registerIpc 时注册）。
    this.notifyRenderer?.(pending)
  }

  /** 渲染层确认结果：true = 关闭（放行并退出）；false = 取消（保持运行）。 */
  confirmQuit(quit: boolean): void {
    this.awaiting = false
    if (!quit) return
    this.bypass = true
    this.deps.markCleanExit()
    this.deps.quitApp()
  }
}
