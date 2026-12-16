// ADR-027（Flow 8）：退出确认层——主进程拦截关窗/退出后经 `lifecycle:quit-requested` 推送。
// 仅当有未决改动（pending 变更项）时出现；[关闭] 放行退出，[取消] 保持运行。
// 应用内确认层而非原生 dialog：主进程的拦截发生在 close 事件里，此时弹原生框会与窗口生命周期打架。
import { useEffect, useState } from 'react'

export function QuitConfirm() {
  const [pending, setPending] = useState<number | null>(null)

  useEffect(() => {
    const off = window.neonforge.lifecycle?.onQuitRequested?.((n) => setPending(n))
    return () => {
      off?.()
    }
  }, [])

  if (pending === null) return null
  const decide = (quit: boolean) => {
    setPending(null)
    void window.neonforge.lifecycle?.quitConfirm?.(quit)
  }
  return (
    <div className="nf-quitconfirm" role="dialog" aria-modal="true" aria-label="退出确认">
      <div className="nf-quitconfirm__box">
        <p className="nf-quitconfirm__title">
          有 {pending} 处改动待你确认（已写入，关闭后保留审核记录）
        </p>
        <p className="nf-quitconfirm__hint">关闭后仍可在下次启动的产物区确认保留或回滚。</p>
        <div className="nf-quitconfirm__actions">
          <button
            type="button"
            className="nf-quitconfirm__cancel"
            onClick={() => decide(false)}
            autoFocus
          >
            取消
          </button>
          <button type="button" className="nf-quitconfirm__quit" onClick={() => decide(true)}>
            关闭
          </button>
        </div>
      </div>
    </div>
  )
}
