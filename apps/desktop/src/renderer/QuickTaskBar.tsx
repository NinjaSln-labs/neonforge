// ADR-023：快速路径执行条（轻任务零确认卡之后的可见/可撤销安全网）。
// 显示条件：当前任务的快速授权已被自动确认（quickAuthorization.autoConfirmed）。
// 内容：改了什么（producedFiles）+ 验证证据摘要 + 一键撤销（changeset 整集回滚）。
// 撤销后条收起为「已撤销」；危险审批未决时（pending==='approval'）不显示撤销按钮。
import { useState } from 'react'
import type { ConversationState } from '../domain/conversationState'
import { IconRotateCcw } from './icons'

export function QuickTaskBar({
  sessionId,
  state,
  version,
}: {
  sessionId: string
  state: ConversationState
  /** 状态转换计数——读 stateRef 的渲染点依赖它触发重渲染 */
  version: number
}) {
  void version
  const [revoked, setRevoked] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const auth = state.quickAuthorization
  if (!auth || !auth.autoConfirmed) return null
  const files = [...state.producedFiles]
  if (files.length === 0 && !state.resolutionConfirmed) return null
  if (revoked) {
    return (
      <div className="nf-quickbar nf-quickbar--revoked" role="status">
        本次改动已撤销。
      </div>
    )
  }
  const done = state.resolutionConfirmed
  const canUndo = state.pending !== 'approval' && files.length > 0
  const undo = async () => {
    if (busy) return
    setBusy(true)
    setError(null)
    try {
      const r = await window.neonforge.changeset?.revert(sessionId)
      if (r?.ok) {
        setRevoked(true)
      } else {
        setError(
          r && r.conflicted.length > 0
            ? `部分文件已被外部修改，无法自动撤销（${r.conflicted.join('、')}）`
            : (r?.error ?? '撤销失败'),
        )
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : '撤销失败')
    } finally {
      setBusy(false)
    }
  }
  return (
    <div
      className={`nf-quickbar${done ? ' nf-quickbar--done' : ''}`}
      role="status"
      aria-label="快速任务执行结果"
    >
      <div className="nf-quickbar__text">
        {done
          ? `已直接完成——改了 ${files.length} 个文件`
          : `已按你的指令直接执行——改了 ${files.length} 个文件`}
        {files.length > 0 && `：${files.slice(0, 6).join('、')}${files.length > 6 ? ' …' : ''}`}
      </div>
      {canUndo && (
        <button type="button" className="nf-quickbar__undo" onClick={() => void undo()}>
          <IconRotateCcw size={12} /> {busy ? '撤销中…' : '一键撤销'}
        </button>
      )}
      {error && <div className="nf-quickbar__err">{error}</div>}
    </div>
  )
}
