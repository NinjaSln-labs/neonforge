// 统一 diff 生成（P2 Flow 6 真实 diff 供给）：基线内容 ↔ 当前内容 → 供渲染与应用的标准 unified diff。
// 分工（与既有模块对齐）：
//   main/applyDiff.parseUnifiedDiff = 面向应用（本模块输出必须能被它解析回来）
//   renderer/diffRender.parseDiffLines = 面向渲染（行级分类，保留上下文）
// 纯函数、无 IO——L1 可测。
//
// 算法说明：不做完整 LCS（大文件 O(n²) 不划算）——剥离公共前后缀，中段整体记 -/+。
// 对「整文件写入 / 局部替换」两类真实写入足够；审核的目的是「看清这处替换了什么」。

export interface UnifiedDiffOptions {
  /** 每个 hunk 的上下文行数（默认 3，与 git 一致） */
  context?: number
  /** 输出最大字符数（超限按整行截断并附提示行，绝不截断半行——提示行不参与 diff 解析） */
  maxChars?: number
}

/** 行拆分：末尾换行不算一行（"a\nb\n" → ['a','b']，而不是 ['a','b','']）。
 *  hunk 头计数必须按真实行数——否则标准解析器（git apply / 渲染器）会多算一个空行。 */
function splitLines(content: string): { lines: string[]; finalNewline: boolean } {
  const raw = content.split('\n')
  const finalNewline = raw.length > 0 && raw[raw.length - 1] === ''
  if (finalNewline) raw.pop()
  return { lines: raw, finalNewline }
}

export interface Hunk {
  oldStart: number // 1-based（0 = 空文件侧）
  oldCount: number
  newStart: number
  newCount: number
  lines: string[] // 带前缀（' ' / '-' / '+'），不含 hunk 头
}

/** 生成 hunk 列表（不含 ---/+++ 文件头）。
 *  before=null → 新建文件（old 侧 0 行）；after=null → 删除文件（new 侧 0 行）；无变化 → []。 */
export function buildHunks(before: string | null, after: string | null, context = 3): Hunk[] {
  if (before === null && after === null) return []
  const a = before === null ? [] : splitLines(before).lines
  const b = after === null ? [] : splitLines(after).lines
  if (before === null) {
    return [
      {
        oldStart: 0,
        oldCount: 0,
        newStart: 1,
        newCount: b.length,
        lines: b.map((l) => `+${l}`),
      },
    ]
  }
  if (after === null) {
    return [
      {
        oldStart: 1,
        oldCount: a.length,
        newStart: 0,
        newCount: 0,
        lines: a.map((l) => `-${l}`),
      },
    ]
  }
  // 公共前后缀
  let prefix = 0
  while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) prefix++
  let suffix = 0
  while (
    suffix < a.length - prefix &&
    suffix < b.length - prefix &&
    a[a.length - 1 - suffix] === b[b.length - 1 - suffix]
  ) {
    suffix++
  }
  if (prefix === a.length && prefix === b.length) return [] // 内容相同
  const ctx = Math.max(0, context)
  const ctxStart = Math.max(0, prefix - ctx)
  const oldEnd = a.length - suffix
  const newEnd = b.length - suffix
  const ctxEnd = Math.min(a.length, oldEnd + ctx) // old/new 尾部等长（suffix 段相同）
  const lines: string[] = []
  for (let i = ctxStart; i < prefix; i++) lines.push(` ${a[i]}`)
  for (let i = prefix; i < oldEnd; i++) lines.push(`-${a[i]}`)
  for (let i = prefix; i < newEnd; i++) lines.push(`+${b[i]}`)
  for (let i = oldEnd; i < ctxEnd; i++) lines.push(` ${a[i]}`)
  // 行号：上下文起点之前两文件逐行相同 → 起始行号一致
  return [
    {
      oldStart: ctxStart + 1,
      oldCount: ctxEnd - ctxStart,
      newStart: ctxStart + 1,
      newCount: newEnd - ctxStart + (ctxEnd - oldEnd),
      lines,
    },
  ]
}

/** 基线内容 ↔ 当前内容 → 完整 unified diff 文本；无变化返回 null（调用方据此不渲染 diff 卡）。 */
export function buildUnifiedDiff(
  filePath: string,
  before: string | null,
  after: string | null,
  opts: UnifiedDiffOptions = {},
): string | null {
  const hunks = buildHunks(before, after, opts.context ?? 3)
  if (hunks.length === 0) return null
  const out: string[] = [
    `--- ${before === null ? '/dev/null' : `a/${filePath}`}`,
    `+++ b/${filePath}`,
  ]
  for (const h of hunks) {
    out.push(`@@ -${h.oldStart},${h.oldCount} +${h.newStart},${h.newCount} @@`)
    out.push(...h.lines)
  }
  const maxChars = opts.maxChars ?? 256_000
  const kept: string[] = []
  let size = 0
  for (const line of out) {
    const add = line.length + 1
    if (size + add > maxChars) {
      kept.push('… diff 过长已截断（仅显示开头部分）')
      break
    }
    kept.push(line)
    size += add
  }
  return `${kept.join('\n')}\n`
}

/** 按 hunk 行号忠实应用统一 diff（n 行替换 m 行、多点插入/删除都正确）。
 *
 *  为什么不用 applyDiff.applyDiffToFile：它的 parseUnifiedDiff 把连续 `+` 行各自推进目标行号，
 *  整个替换块会被拆到不同行组（3 del + 3 add 只在首行成组），应用后顺序错乱（2026-12-15 往返实测：
 *  期望 new-a/new-b/new-c，结果 new-a/new-c/old-c）。那个实现只覆盖「1:1 替换 + 单点插入」，
 *  而真实 diff 供给必须**往返无损**——本函数按标准算法逐 hunk 消费源行，是交付层的应用入口。 */
export function applyUnifiedDiffText(
  content: string,
  diffText: string,
): { ok: true; content: string } | { ok: false; error: string } {
  const { lines: src, finalNewline } = splitLines(content)
  const out: string[] = []
  let cursor = 0 // 源行游标（0-based）
  let inHunk = false
  for (const line of diffText.split('\n')) {
    if (line.startsWith('@@')) {
      const m = line.match(/@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/)
      if (!m) return { ok: false, error: `无法解析 hunk 头：${line}` }
      // 上一个 hunk 的源段必须已完整消费（源游标已推进到它的末尾——hunk 头里的起点与当前游标比对）
      const hunkOldStart = parseInt(m[1], 10)
      // 上下文：源游标推进到本 hunk 起点前（header 前的空隙原样保留）
      const start = hunkOldStart === 0 ? 0 : hunkOldStart - 1
      if (start < cursor) return { ok: false, error: 'hunk 与已应用区重叠' }
      while (cursor < start) out.push(src[cursor++])
      inHunk = true
      continue
    }
    if (!inHunk) continue // ---/+++ 文件头
    if (line.startsWith('+')) {
      out.push(line.slice(1))
    } else if (line.startsWith('-')) {
      if (cursor >= src.length) return { ok: false, error: 'diff 删除行超出文件范围' }
      cursor++ // 丢弃源行
    } else if (line.startsWith(' ')) {
      if (cursor >= src.length) return { ok: false, error: 'diff 上下文行超出文件范围' }
      out.push(src[cursor++])
    } else if (line.length === 0) {
      // 末尾空串（split 产物）——不视为内容
    } else {
      return { ok: false, error: `无法解析 diff 行：${line}` }
    }
  }
  if (!inHunk) return { ok: false, error: 'diff 中没有 hunk' }
  while (cursor < src.length) out.push(src[cursor++])
  return { ok: true, content: out.join('\n') + (finalNewline ? '\n' : '') }
}
