import type { ReactElement } from 'react'
import type { ProblemInstance, ProblemStatus } from './types'
import { IconCheck, IconDot, IconPlus } from './icons'

// 问题台账（ticket 06）：问题 = 一等公民 + 断点续做 + 复开
// 2026-12-01 全量审计 D-9：状态收窄到实现真实产出的两种（执行中 / 已关闭）。
// 原 7 态里「理解中/方案待确认/待你操作/已交付/失败可恢复」没有任何写入方，
// 属于未落地的目标态——保留它们只会让 UI 承诺一个永远不出现的状态机。
const STATUS_LABEL: Record<ProblemStatus, string> = {
  executing: '执行中',
  closed: '已关闭',
}
// 2026-08-03 B2 审计修复：状态圆点字符（●◉✓✕）→ SVG（颜色由 .nf-ledger__dot--<status> 控制，文本标签已双编码）
const STATUS_DOT: Record<ProblemStatus, () => ReactElement> = {
  executing: () => <IconDot size={12} />,
  closed: () => <IconCheck size={12} />,
}

export default function SessionPanel({
  problems,
  activeId,
  onSelect,
  onNew,
}: {
  problems: ProblemInstance[]
  activeId: string | null
  onSelect: (id: string) => void
  onNew: () => void
}) {
  return (
    <section className="nf-session">
      <header className="nf-session__header">
        {/* 2026-08-03 v31 A3：面板标题语义化（aria heading——读屏文档结构，视觉零变化） */}
        <span role="heading" aria-level={2}>
          问题
        </span>
        <button type="button" className="nf-session__new-problem nf-session__new" onClick={onNew}>
          <IconPlus size={12} /> 新问题
        </button>
      </header>
      <div className="nf-session__list">
        {problems.length === 0 && <p className="nf-placeholder">还没有问题——说出你当前的问题</p>}
        {problems.map((p) => (
          <div
            key={p.id}
            className={`nf-ledger__wrap${activeId === p.id ? ' nf-ledger__wrap--active' : ''}`}
          >
            <button
              type="button"
              className={`nf-ledger__item${activeId === p.id ? ' nf-ledger__item--active' : ''}`}
              onClick={() => onSelect(p.id)}
            >
              <span className={`nf-ledger__dot nf-ledger__dot--${p.status}`} aria-hidden="true">
                {STATUS_DOT[p.status]()}
              </span>
              <span className="nf-ledger__title">{p.title}</span>
              <span className="nf-ledger__meta">
                {STATUS_LABEL[p.status]}
                {p.status === 'closed' && ' · 可重新开始'}
              </span>
            </button>
            {/* 06 断点续做深度（基线 §21）：选中问题展示会话快照——目标/已授权/待办（唤醒上下文） */}
            {activeId === p.id && p.snapshot && (
              <div className="nf-ledger__snapshot">
                {p.snapshot.authorized.length > 0 && (
                  <div className="nf-ledger__snap-row">
                    已授权：
                    {(p.snapshot.authorized as Array<{ tool: string; file: string } | string>)
                      .slice(-3)
                      .map((a) =>
                        typeof a === 'string'
                          ? a.replace(/\[[^\]]+\]\s*/, '')
                          : (a.file.split('/').pop() ?? a.file),
                      )
                      .join(' · ')}
                  </div>
                )}
                {p.snapshot.pending.length > 0 && (
                  <div className="nf-ledger__snap-row">
                    待办：{p.snapshot.pending.slice(-2).join(' · ')}
                  </div>
                )}
              </div>
            )}
          </div>
        ))}
      </div>
    </section>
  )
}
