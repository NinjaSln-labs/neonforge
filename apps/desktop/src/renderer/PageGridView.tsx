// ADR-029（非技术视图）：工程 Tab 的「代码视图 / 页面视图」切换 + 页面卡片网格。
// 数据源全部复用既有只读通道：workspace.listDir（根 + 一层子目录）、workspace.readFile（<title>）、
// changeset.list（蓝点 = 本会话改过）。零新 IPC、零模型依赖。
// 视觉规格：02-components §15（Switch）/ §13（PageCard 200×160）+ 05-visual-spec §8（网格 16px 间距）。
import { useEffect, useState } from 'react'
import { buildPageCards, changedPathsFrom, collectHtmlCandidates, type PageCard } from './pageCards'
import type { DirEntry } from './types'
import { IconFile } from './icons'

export type ProjectView = 'code' | 'pages'

export function ViewSwitch({
  view,
  onChange,
}: {
  view: ProjectView
  onChange: (v: ProjectView) => void
}) {
  return (
    <div className="nf-viewswitch" role="tablist" aria-label="工程视图">
      <button
        type="button"
        role="tab"
        aria-selected={view === 'code'}
        className={`nf-viewswitch__item${view === 'code' ? ' nf-viewswitch__item--active' : ''}`}
        onClick={() => onChange('code')}
      >
        ‹› 代码视图
      </button>
      <button
        type="button"
        role="tab"
        aria-selected={view === 'pages'}
        className={`nf-viewswitch__item${view === 'pages' ? ' nf-viewswitch__item--active' : ''}`}
        onClick={() => onChange('pages')}
      >
        ▦ 页面视图
      </button>
    </div>
  )
}

export function PageGridView({
  rootPath,
  sessionId,
  refreshKey,
  onOpenFile,
}: {
  rootPath: string
  sessionId?: string
  refreshKey?: number
  onOpenFile: (path: string) => void
}) {
  const [cards, setCards] = useState<PageCard[] | null>(null)

  useEffect(() => {
    let alive = true
    if (!rootPath) {
      setCards([])
      return
    }
    void (async () => {
      try {
        const root = await window.neonforge.workspace.listDir(rootPath)
        const dirs = root.filter((e) => e.kind === 'dir').slice(0, 20)
        const kids = await Promise.all(
          dirs.map((d) => window.neonforge.workspace.listDir(d.path).catch((): DirEntry[] => [])),
        )
        const candidates = collectHtmlCandidates(root, kids)
        if (candidates.length === 0) {
          if (alive) setCards([])
          return
        }
        // 读内容取 <title>（每卡至多 1 次读；失败退回文件名）
        const withContent = await Promise.all(
          candidates.map(async (c) => {
            const res = await window.neonforge.workspace.readFile(c.path).catch(() => null)
            return {
              ...c,
              content: res && res.ok ? (res as { content: string }).content : null,
            }
          }),
        )
        // 变更集 → 蓝点（只在本会话有记录时才查；无 sessionId 视作未改）
        const set = sessionId
          ? await window.neonforge.changeset
              ?.list(sessionId)
              .then((cs) =>
                changedPathsFrom(
                  cs?.items?.map((i) => ({ path: i.path, status: i.status })) ?? null,
                ),
              )
              .catch(() => changedPathsFrom(null))
          : changedPathsFrom(null)
        if (!alive) return
        setCards(buildPageCards(withContent, set ?? new Set()))
      } catch {
        if (alive) setCards([])
      }
    })()
    return () => {
      alive = false
    }
  }, [rootPath, sessionId, refreshKey])

  if (cards === null) return <p className="nf-placeholder">正在读取页面…</p>
  if (cards.length === 0) {
    return (
      <div className="nf-pages__empty">
        <p className="nf-placeholder">还没有页面——让搭档先做出一个页面（.html）</p>
      </div>
    )
  }
  return (
    <div className="nf-pages" role="list" aria-label="页面卡片">
      {cards.map((c) => (
        <button
          key={c.path}
          type="button"
          role="listitem"
          className={`nf-pagecard${c.changed ? ' nf-pagecard--changed' : ''}`}
          title={c.path}
          onClick={() => onOpenFile(c.path)}
        >
          {c.changed ? <span className="nf-pagecard__dot" aria-label="搭档改过" /> : null}
          <IconFile size={24} />
          <span className="nf-pagecard__title">{c.title}</span>
          <span className="nf-pagecard__subtitle">{c.subtitle}</span>
        </button>
      ))}
    </div>
  )
}
