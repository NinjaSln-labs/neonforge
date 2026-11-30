// applyDiff：统一 diff 解析 + 应用 + 快照回滚（05 交付包执行层 A1）
// V1 支持：行级新增/删除/替换（统一 diff 格式）；复杂变更（重命名/二进制）返回不支持
import { readFileSync, writeFileSync, existsSync, unlinkSync, lstatSync } from 'node:fs'
import { createHash } from 'node:crypto'

/**
 * 2026-11-30 全量审计 P0-3：目标若是符号链接则拒绝——快照/回滚都**不得**跟随 symlink 写出根外。
 *
 * 原实现 `writeFileSync(bak, …)` 会跟随 symlink：不可信仓库里预置
 * `x.txt.nf-bak -> ~/.bashrc`，用户/模型编辑 x.txt 就把项目内容写进任意可写路径
 *（本机实测：受害文件被覆盖，symlink 保持原样）。写入边界的 assertNoSymlinkEscape
 * 只校验**被写文件**，`.nf-bak` 这条旁路整条暴露。
 *
 * lstat 不跟随链接；ENOENT = 目标不存在（可安全创建）。
 */
function isSymlinkOrUnsafe(p: string): boolean {
  try {
    return lstatSync(p).isSymbolicLink()
  } catch {
    return false // 不存在 → 可安全创建（父目录的真实性由写入边界另行负责）
  }
}

export interface DiffChange {
  line: number // 目标行号（1-based——原始文件）
  type: 'add' | 'del' | 'replace'
  content: string // 新增/替换的内容（del 为空）
}

// 解析统一 diff 文本 → 变更集合（多 hunk 支持——按原始文件行号）
export function parseUnifiedDiff(diffText: string): DiffChange[] {
  const lines = diffText.split(/\r?\n/)
  const changes: DiffChange[] = []
  let targetLine = 0 // 当前 hunk 的目标起始行（1-based）
  let inHunk = false

  for (const line of lines) {
    if (line.startsWith('@@')) {
      // @@ -start,count +start,count @@
      const m = line.match(/@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/)
      targetLine = m ? parseInt(m[1], 10) : 0
      inHunk = true
      continue
    }
    if (!inHunk) continue // hunk 之前的 `---`/`+++` 文件头——直接跳过
    if (line.startsWith('+')) {
      changes.push({ line: targetLine, type: 'add', content: line.slice(1) })
      targetLine++
    } else if (line.startsWith('-')) {
      changes.push({ line: targetLine, type: 'del', content: '' })
      // 删除不推进**目标**行号（同一目标位置依次删除）；连续删除的排序由
      // applyDiffToFile 的 groupedDel 处理（见该函数注释）
    } else if (line.startsWith(' ')) {
      targetLine++ // 上下文行——推进
    } else if (line.trim() === '') {
      // 空行（diff 分隔）——结束 hunk
      inHunk = false
    }
  }
  return changes
}

// 应用变更到文件（从后往前应用——行号不偏移）
export function applyDiffToFile(
  filePath: string,
  changes: DiffChange[],
): { ok: true; file: string } | { ok: false; error: string } {
  if (!existsSync(filePath)) return { ok: false, error: `文件不存在: ${filePath}` }
  let contentLines: string[]
  try {
    contentLines = readFileSync(filePath, 'utf-8').split(/\r?\n/)
  } catch (e) {
    return { ok: false, error: `读取失败: ${e instanceof Error ? e.message : String(e)}` }
  }

  // 按行号分组——从后往前应用
  const byLine = new Map<number, DiffChange[]>()
  for (const c of changes) {
    if (c.line < 1 || c.line > contentLines.length + 1) continue
    if (!byLine.has(c.line)) byLine.set(c.line, [])
    byLine.get(c.line)!.push(c)
  }

  const sorted = [...byLine.keys()].sort((a, b) => b - a)
  for (const ln of sorted) {
    const group = byLine.get(ln)!
    // 同一行：del + add = replace；仅 add = 插入；仅 del = 删除
    //
    // 2026-11-30 全量审计 P0-4：`del` 计数必须整体消费。
    // 解析器把连续 N 个 `-` 行都记在同一 targetLine（删除不推进目标行号），
    // 原实现每行只 `splice(ln-1, 1)` 一次 → 连续删除只删掉第一行，其余静默留下，
    // 却仍返回 {ok:true}（实测删 b/c/d 只剩 b 被删）。
    // 语义：同一目标行上的 delCount 个 del = 从该行起连续删除 delCount 行。
    const delCount = group.filter((c) => c.type === 'del').length
    const adds = group.filter((c) => c.type === 'add')
    if (delCount > 0 && adds.length > 0) {
      // replace：删除 delCount 行原内容，插入新增
      contentLines.splice(ln - 1, delCount, ...adds.map((c) => c.content))
    } else if (adds.length > 0) {
      contentLines.splice(ln - 1, 0, ...adds.map((c) => c.content))
    } else if (delCount > 0) {
      contentLines.splice(ln - 1, delCount)
    }
  }

  try {
    writeFileSync(filePath, contentLines.join('\n'), 'utf-8')
  } catch (e) {
    return { ok: false, error: `写入失败: ${e instanceof Error ? e.message : String(e)}` }
  }
  return { ok: true, file: filePath }
}

// 写前快照（<file>.nf-bak——原内容）
// 登记快照路径（cleanupSnapshots 任务边界清理用——UAT #6：nf-bak 残留无清理/对账不覆盖）
const snapshotPaths = new Set<string>()

export function snapshot(filePath: string): string | null {
  try {
    if (!existsSync(filePath)) return null
    const bak = filePath + '.nf-bak'
    // 2026-11-30 P0-3：目标为符号链接 → 拒绝（否则 writeFileSync 跟随链接写出根外）
    if (isSymlinkOrUnsafe(bak)) return null
    // 旧快照（普通文件）先删——保持原「每次写前覆盖快照」语义；随后用 wx 排他创建，
    // 消除「检查与写入之间被换成链接」的窗口（TOCTOU）。
    try {
      unlinkSync(bak)
    } catch {
      /* 不存在——首次创建 */
    }
    writeFileSync(bak, readFileSync(filePath, 'utf-8'), { mode: 0o600, flag: 'wx' })
    snapshotPaths.add(bak)
    return bak
  } catch {
    // 排他失败（竞态下被替换）或其它 I/O 错误——不做覆盖，调用方拿 null 不登记
    return null
  }
}

// 任务边界清理：删除本任务全部写前快照（已解决/新目标确认后回滚语义终结——nf-bak 不再残留工作区）
export function cleanupSnapshots(): { removed: number } {
  let removed = 0
  for (const bak of snapshotPaths) {
    try {
      if (existsSync(bak)) {
        unlinkSync(bak)
        removed++
      }
    } catch {
      /* 单个清理失败不阻断——下轮任务边界再试 */
    }
  }
  snapshotPaths.clear()
  return { removed }
}

/**
 * 从快照恢复。
 *
 * 2026-11-29 审计修复（P1-3-11）：原实现**无条件**用 `.nf-bak` 覆盖当前文件。
 * 与整集回滚（`changeSetService.revert` 先校验 `nowHash === item.afterHash` 再覆盖）
 * 语义矛盾：单文件回滚会静默冲掉用户在本任务之后的手工修改，却仍被标记为 `reverted`。
 *
 * 现要求调用方给出「期望的当前内容」——即本变更集写下的结果。内容对不上就不覆盖，
 * 返回 conflict 让上层记成 `conflicted`（与整集回滚一致）。
 *
 * `expect` 省略时保留旧行为（供无变更集记录的 `tools:revert` 兼容路径使用），
 * 但**只有**在确实没有变更集条目时才应省略。
 */
export function revert(
  filePath: string,
  expect?: { afterHash: string | null },
): { ok: true } | { ok: false; error: string; conflict?: true } {
  const bak = filePath + '.nf-bak'
  // 2026-11-30 P0-3：回滚也是写——目标或被写文件任一为符号链接即拒绝。
  // 否则项目内一个 symlink 就能把「回滚」变成「向任意路径写内容」。
  if (isSymlinkOrUnsafe(bak)) {
    return { ok: false, error: `快照被替换为符号链接，拒绝回滚：${bak}` }
  }
  if (isSymlinkOrUnsafe(filePath)) {
    return { ok: false, error: `目标文件是符号链接，拒绝回滚：${filePath}` }
  }
  if (!existsSync(bak)) return { ok: false, error: `无快照可回滚: ${filePath}` }
  if (expect) {
    // 与整集回滚同一判据：当前内容哈希必须等于本变更集写下的 afterHash
    const now = existsSync(filePath) ? readFileSync(filePath, 'utf-8') : null
    const nowHash = now === null ? null : createHash('sha256').update(now).digest('hex')
    if (nowHash !== expect.afterHash) {
      return {
        ok: false,
        conflict: true,
        error: `文件已被其他改动修改，回滚会覆盖这些改动：${filePath}`,
      }
    }
  }
  try {
    writeFileSync(filePath, readFileSync(bak, 'utf-8'), 'utf-8')
    return { ok: true }
  } catch (e) {
    return { ok: false, error: `回滚失败: ${e instanceof Error ? e.message : String(e)}` }
  }
}
