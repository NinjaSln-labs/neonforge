// ADR-029（非技术视图）：页面卡片派生——纯映射（L1 可测，不碰 fs/electron）。
//
// 页面 = 项目里的一层 HTML 文件（根目录 + 一层子目录）；标题取 <title>（失败退回文件名）。
// 蓝色圆点标记 = 该文件在本会话变更集中有 applied/pending 项（「搭档改过」）。
import type { DirEntry } from './types'

export interface PageCard {
  /** 文件绝对路径（点击卡片时打开） */
  path: string
  /** 卡片标题（<title> 或文件名去扩展名） */
  title: string
  /** 副标题（「HTML 页面」+ 是否有改动） */
  subtitle: string
  /** 搭档改过（变更集中有 applied/pending 项） */
  changed: boolean
}

/** 从文件内容取 <title>；无/空 → null（调用方退回文件名）。 */
export function titleFromHtml(content: string): string | null {
  const m = content.match(/<title[^>]*>([\s\S]*?)<\/title>/i)
  const t = m?.[1]?.replace(/\s+/g, ' ').trim()
  return t ? t.slice(0, 60) : null
}

/** 文件名 → 卡片标题（去目录、去 .html 后缀）。 */
export function titleFromPath(filePath: string): string {
  const name = filePath.split(/[/\\]/).pop() ?? filePath
  return name.replace(/\.html?$/i, '') || '页面'
}

const HTML_RE = /\.html?$/i

/** 顶层条目 + 一层子目录 → HTML 页面候选（路径列表；不含读取内容）。 */
export function collectHtmlCandidates(
  rootEntries: DirEntry[],
  childEntries: DirEntry[][],
): Array<{ path: string; name: string }> {
  const out: Array<{ path: string; name: string }> = []
  for (const e of rootEntries) {
    if (e.kind === 'file' && HTML_RE.test(e.name)) out.push({ path: e.path, name: e.name })
  }
  for (const kids of childEntries) {
    for (const e of kids) {
      if (e.kind === 'file' && HTML_RE.test(e.name)) out.push({ path: e.path, name: e.name })
    }
  }
  return out
}

/** 变更集（items 的 path/status）→ 被改过的文件集合（applied/pending 才算——rejected/reverted 不算）。 */
export function changedPathsFrom(
  changeItems: Array<{ path: string; status: string }> | null,
): Set<string> {
  const set = new Set<string>()
  for (const it of changeItems ?? []) {
    if (it.status === 'applied' || it.status === 'pending') set.add(it.path)
  }
  return set
}

/** 组装卡片（上层已读取内容；changed 集合按绝对路径比对）。 */
export function buildPageCards(
  candidates: Array<{ path: string; name: string; content: string | null }>,
  changed: Set<string>,
): PageCard[] {
  return candidates.map((c) => {
    const title = (c.content !== null ? titleFromHtml(c.content) : null) ?? titleFromPath(c.path)
    const isChanged = changed.has(c.path)
    return {
      path: c.path,
      title,
      subtitle: isChanged ? 'HTML 页面 · 搭档改过' : 'HTML 页面',
      changed: isChanged,
    }
  })
}
