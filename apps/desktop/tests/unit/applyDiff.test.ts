import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import path from 'node:path'
import {
  parseUnifiedDiff,
  applyDiffToFile,
  snapshot,
  revert,
  cleanupSnapshots,
} from '../../src/main/applyDiff'

const TMP = '/tmp/nf-unit-test'

describe('applyDiff（L1 领域逻辑——纯函数不变量）', () => {
  beforeEach(() => {
    if (!existsSync(TMP)) mkdirSync(TMP, { recursive: true })
  })
  afterEach(() => {
    rmSync(TMP, { recursive: true, force: true })
  })

  it('解析：替换（del+add 同行）+ 新增', () => {
    const diff = `--- a/t
+++ b/t
@@ -1,4 +1,5 @@
 line1
-line2
+LINE2
 line3
 line4
+line5`
    const changes = parseUnifiedDiff(diff)
    expect(changes).toEqual([
      { line: 2, type: 'del', content: '' },
      { line: 2, type: 'add', content: 'LINE2' },
      { line: 5, type: 'add', content: 'line5' },
    ])
  })

  it('解析：多 hunk 支持（第二个 hunk 行号独立）', () => {
    const diff = `--- a/t
+++ b/t
@@ -1,2 +1,2 @@
 a
-b
+B
@@ -5,1 +5,1 @@
 e
-f
+F`
    const changes = parseUnifiedDiff(diff)
    expect(changes).toEqual([
      { line: 2, type: 'del', content: '' },
      { line: 2, type: 'add', content: 'B' },
      { line: 6, type: 'del', content: '' },
      { line: 6, type: 'add', content: 'F' },
    ])
  })

  it('应用：替换+新增（从后往前——行号不偏移）', () => {
    const file = path.join(TMP, 'a.txt')
    writeFileSync(file, 'line1\nline2\nline3\nline4\n', 'utf-8')
    const diff = `--- a/t
+++ b/t
@@ -1,4 +1,5 @@
 line1
-line2
+LINE2
 line3
 line4
+line5`
    const r = applyDiffToFile(file, parseUnifiedDiff(diff))
    expect(r.ok).toBe(true)
    expect(readFileSync(file, 'utf-8')).toBe('line1\nLINE2\nline3\nline4\nline5\n')
  })

  it('应用：文件不存在 → 错误（不崩）', () => {
    const r = applyDiffToFile(path.join(TMP, 'missing.txt'), [
      { line: 1, type: 'add', content: 'x' },
    ])
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.error).toContain('文件不存在')
  })

  it('快照/回滚：apply 后 revert 恢复原样', () => {
    const file = path.join(TMP, 'b.txt')
    writeFileSync(file, 'alpha\nbeta\n', 'utf-8')
    const bak = snapshot(file)
    expect(bak).toBe(file + '.nf-bak')
    if (bak) expect(existsSync(bak)).toBe(true)
    applyDiffToFile(file, [{ line: 3, type: 'add', content: 'gamma' }])
    expect(readFileSync(file, 'utf-8')).toBe('alpha\nbeta\ngamma\n')
    const rv = revert(file)
    expect(rv.ok).toBe(true)
    expect(readFileSync(file, 'utf-8')).toBe('alpha\nbeta\n')
  })

  it('回滚：无快照 → 错误提示', () => {
    const r = revert(path.join(TMP, 'no-snapshot.txt'))
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.error).toContain('无快照')
  })

  // ==========================================================================
  // 2026-11-30 全量审计 P0-4：交付 diff 多行删除只删一行
  //
  // 解析器把同一 hunk 内连续的 `-` 行都归到同一个 targetLine（删除不推进行号），
  // applyDiffToFile 按行号分组后每组只 splice 一次 → 连续 N 行删除只删掉第一行，
  // 且返回 {ok:true}。用户文件被静默改坏。
  // ==========================================================================
  it('P0-4 连续多行删除 → 全部删除（原实现只删第一行）', () => {
    const file = path.join(TMP, 'multi-del.txt')
    writeFileSync(file, 'a\nb\nc\nd\ne\n', 'utf-8')
    // 源文件删除 b、c、d（第 2..4 行）
    const diff = `--- a/t
+++ b/t
@@ -1,5 +1,2 @@
 a
-b
-c
-d
 e`
    const changes = parseUnifiedDiff(diff)
    expect(changes).toEqual([
      { line: 2, type: 'del', content: '' },
      { line: 2, type: 'del', content: '' },
      { line: 2, type: 'del', content: '' },
    ])
    const r = applyDiffToFile(file, changes)
    expect(r.ok).toBe(true)
    expect(readFileSync(file, 'utf-8')).toBe('a\ne\n')
  })

  it('P0-4 删除内容以 -- 开头的行（diff 里是 ---）→ 不被当成文件头', () => {
    const file = path.join(TMP, 'dashes.txt')
    writeFileSync(file, 'a\n-- sep\nb\n', 'utf-8')
    const diff = `--- a/t
+++ b/t
@@ -1,3 +1,2 @@
 a
--- sep
 b`
    const changes = parseUnifiedDiff(diff)
    expect(changes).toEqual([{ line: 2, type: 'del', content: '' }])
    const r = applyDiffToFile(file, changes)
    expect(r.ok).toBe(true)
    expect(readFileSync(file, 'utf-8')).toBe('a\nb\n')
  })

  // UAT #6（P3）：任务边界清理写前快照——nf-bak 不残留工作区
  it('cleanupSnapshots：删除已登记快照 + 清空登记（无快照文件静默跳过）', () => {
    const f1 = path.join(TMP, 'c1.txt')
    const f2 = path.join(TMP, 'c2.txt')
    writeFileSync(f1, 'one', 'utf-8')
    writeFileSync(f2, 'two', 'utf-8')
    const bak1 = snapshot(f1)
    const bak2 = snapshot(f2)
    expect(existsSync(bak1!)).toBe(true)
    expect(existsSync(bak2!)).toBe(true)
    // 模拟「快照已被外部删掉」——静默跳过不崩
    unlinkSync(bak2!)
    const r = cleanupSnapshots()
    expect(r.removed).toBe(1)
    expect(existsSync(bak1!)).toBe(false)
    // 重复清理 = 空操作
    expect(cleanupSnapshots().removed).toBe(0)
  })

  // ==========================================================================
  // 2026-11-30 全量审计 P0-3：写前快照跟随符号链接 → 可写出项目外
  //
  // `writeFileSync(bak, …)` 会跟随 symlink。不可信仓库里预置一个
  // `x.txt.nf-bak -> ~/.bashrc`，用户/模型编辑 x.txt 即可把项目内容写进任意可写路径
  // （本机实测：受害文件被覆盖，symlink 保持原样）。assertNoSymlinkEscape 只校验
  // 被写文件本身，不校验 .nf-bak —— 快照这条旁路整条暴露。
  // ==========================================================================
  it('P0-3 快照目标若是符号链接 → 拒绝写入，受害文件不被覆盖', () => {
    const victim = path.join(TMP, 'victim.txt')
    const target = path.join(TMP, 'evil.txt')
    writeFileSync(victim, 'SECRET-ORIGINAL\n', 'utf-8')
    writeFileSync(target, 'PROJECT-CONTENT\n', 'utf-8')
    // 预置攻击形态：evil.txt.nf-bak 指向项目外的受害文件
    symlinkSync(victim, target + '.nf-bak')

    const bak = snapshot(target)
    // 拒绝：不返回快照路径（调用方据此不登记）
    expect(bak).toBeNull()
    // 受害文件内容必须不变
    expect(readFileSync(victim, 'utf-8')).toBe('SECRET-ORIGINAL\n')
    // 链接本身也不能被替换/删除
    expect(lstatSync(target + '.nf-bak').isSymbolicLink()).toBe(true)
  })

  it('P0-3 回滚目标若是符号链接 → 拒绝（不借 nf-bak 写根外）', () => {
    const victim = path.join(TMP, 'victim2.txt')
    const target = path.join(TMP, 'evil2.txt')
    writeFileSync(victim, 'SECRET-ORIGINAL\n', 'utf-8')
    writeFileSync(target + '.nf-bak', 'ATTACKER-CONTENT\n', 'utf-8')
    // 被写文件本身是 symlink → 指向项目外
    symlinkSync(victim, target)

    const r = revert(target)
    expect(r.ok).toBe(false)
    expect(readFileSync(victim, 'utf-8')).toBe('SECRET-ORIGINAL\n')
  })
})
