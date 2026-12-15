// 2026-12-15（V1.5 Flow 5③）：失败包横幅（ErrorBanner 规格落地）。
// 规格来源：docs/product/02-components.md §12（四段结构 + 非模态 + 从顶部滑入 + 两变体）。
// 数据来源：当前消息流中**最后一条** assistant error 消息（buildFailurePackage 纯映射）；
// 本轮写入文件数取领域权威 stateRef.current.producedFiles（不读镜像 prop）。
// 关闭是本地态（dismissedErrorId）——同一错误重新出现（新消息 id）自动再展示。
import { useMemo, useState } from 'react'
import type { Msg } from './ConversationPanel'
import { buildFailurePackage, type FailureAction } from './failurePackage'
import { IconX } from './icons'

export function FailureBanner({
  messages,
  producedFiles,
  working,
  onRetry,
  onUpdateKey,
}: {
  messages: Msg[]
  producedFiles: number
  working: boolean
  onRetry: () => void
  onUpdateKey: () => void
}) {
  const [dismissedId, setDismissedId] = useState<string | null>(null)
  // 最后一条错误消息（按消息 id 区分——空响应重试后新消息重新展示）
  const errorMsg = useMemo(() => {
    for (let i = messages.length - 1; i >= 0; i--) {
      const m = messages[i]
      if (m.role === 'assistant' && m.status === 'error') return m
    }
    return null
  }, [messages])
  const pkg = errorMsg
    ? buildFailurePackage({
        errorType: errorMsg.error,
        partial: (errorMsg.content ?? '').trim().length > 0,
        producedFiles,
      })
    : null
  if (!pkg) return null
  const msgId = errorMsg?.id ?? 'no-id'
  if (dismissedId === msgId) return null
  const runAction = (a: FailureAction) => {
    if (a === 'retry') onRetry()
    else if (a === 'update-key') onUpdateKey()
    else setDismissedId(msgId)
  }
  return (
    <div
      className={`nf-banner nf-banner--${pkg.severity}`}
      role="alert"
      aria-label="失败包"
      data-error-type={pkg.errorType}
    >
      <div className="nf-banner__body">
        <span className="nf-banner__title">{pkg.title}</span>
        <span className="nf-banner__line">{pkg.impact}</span>
        <span className="nf-banner__line">{pkg.recovery}</span>
      </div>
      <div className="nf-banner__actions">
        {pkg.actions.map((a) => (
          <button
            key={a}
            type="button"
            className={`nf-banner__btn nf-banner__btn--${a}`}
            disabled={a === 'retry' && working}
            onClick={() => runAction(a)}
          >
            {a === 'retry' ? '重试' : a === 'update-key' ? '更新 Key' : '我知道了'}
          </button>
        ))}
        <button
          type="button"
          className="nf-banner__close"
          aria-label="关闭失败包"
          onClick={() => setDismissedId(msgId)}
        >
          <IconX size={12} />
        </button>
      </div>
    </div>
  )
}
