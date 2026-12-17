import type { ReactElement } from 'react'
import type { ProblemInstance, ProblemStatus } from './types'
import { IconCheck, IconDot, IconPlus, IconX } from './icons'

// 问题台账（ticket 06）：问题 = 一等公民 + 断点续做 + 复开
// 2026-12-17（ADR-030）：7 态全部由真实流程事实派生（problemStore.deriveProblemStatus →
// MainWorkspace 状态派生 effect）——2026-12-01 D-9 曾因 5 态无写入方收窄到 2 态，现已补回写入方与测试。
const STATUS_LABEL: Record<ProblemStatus, string> = {
  understanding: '理解中',
  'awaiting-plan': '方案待确认',
  executing: '执行中',
  'awaiting-input': '待你操作',
  delivered: '已交付',
  closed: '已关闭',
  'failed-recoverable': '失败可恢复',
}
// 2026-08-03 B2 审计修复：状态圆点字符（●◉✓✕）→ SVG（颜色由 .nf-ledger__dot--<status> 控制，文本标签已双编码）
const STATUS_DOT: Record<ProblemStatus, () => ReactElement> = {
  understanding: () => <IconDot size={12} />,
  'awaiting-plan': () => <IconDot size={12} />,
  executing: () => <IconDot size={12} />,
  'awaiting-input': () => <IconDot size={12} />,
  delivered: () => <IconDot size={12} />,
  closed: () => <IconCheck size={12} />,
  'failed-recoverable': () => <IconX size={12} />,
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
