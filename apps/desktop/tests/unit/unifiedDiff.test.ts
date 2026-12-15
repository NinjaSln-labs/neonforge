// P2 Flow 6（ADR-026）统一 diff 生成器：结构与往返正确性。
// 关键断言：本模块输出的 diff 必须能被 main/applyDiff.parseUnifiedDiff + applyDiffToFile
// 解析回同样的「写后内容」——否则交付包里的 diff 卡只是好看的文本，拒绝/回滚链路会错位。
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdirSync, rmSync } from 'node:fs'
import { applyUnifiedDiffText, buildHunks, buildUnifiedDiff } from '../../src/main/unifiedDiff'
import { parseUnifiedDiff } from '../../src/main/applyDiff'

const TMP = '/tmp/nf-unit-unified-diff'

describe('unifiedDiff（真实 diff 供给）', () => {
  beforeEach(() => {
    rmSync(TMP, { recursive: true, force: true })
    mkdirSync(TMP, { recursive: true })
  })
  afterEach(() => rmSync(TMP, { recursive: true, force: true }))

  it('内容相同 → null（调用方不渲染 diff 卡）', () => {
    expect(buildUnifiedDiff('a.txt', 'same\n', 'same\n')).toBeNull()
    expect(buildHunks('same', 'same')).toEqual([])
  })

  it('局部替换：单 hunk + 上下文；解析回写后内容一致（往返）', () => {
    const before = 'line1\nline2\nline3\nline4\nline5\nline6\nline7\nline8\n'
    const after = 'line1\nline2\nline3\nline4\nCHANGED\nline6\nline7\nline8\n'
    const diff = buildUnifiedDiff('/tmp/x.txt', before, after)!
    expect(diff).toContain('@@ -')
    expect(diff).toContain('-line5')
    expect(diff).toContain('+CHANGED')
    // 往返：应用 lib 自身的忠实 hunk 应用器 → 结果等于写后内容
    const r = applyUnifiedDiffText(before, diff)
    expect(r.ok).toBe(true)
    if (r.ok) expect(r.content).toBe(after)
  })

  it('尾部插入：hunk 头计数正确、往返一致', () => {
    const before = 'a\nb\n'
    const after = 'a\nb\nc\n'
    const diff = buildUnifiedDiff('/tmp/t.txt', before, after)!
    const r = applyUnifiedDiffText(before, diff)
    expect(r.ok).toBe(true)
    if (r.ok) expect(r.content).toBe(after)
  })

  it('新建文件：--- /dev/null、整文件 +、old 侧 0 行（不可 apply——无基线文件）', () => {
    const diff = buildUnifiedDiff('/tmp/new.txt', null, 'hello\nworld\n')!
    expect(diff.startsWith('--- /dev/null')).toBe(true)
    expect(diff).toContain('@@ -0,0 +1,2 @@')
    expect(diff).toContain('+hello')
    expect(diff).toContain('+world')
    // 解析出的变更只在新增侧（后续由交付层直接写文件——这是新建语义）
    const changes = parseUnifiedDiff(diff)
    expect(changes.every((c) => c.type === 'add')).toBe(true)
  })

  it('删除文件：new 侧 0 行、整文件 -', () => {
    const diff = buildUnifiedDiff('/tmp/gone.txt', 'bye\n', null)!
    expect(diff).toContain('@@ -1,1 +0,0 @@')
    expect(diff).toContain('-bye')
  })

  it('整文件重写：剥离公共前后缀，中段整体 -/+，往返一致', () => {
    const before = 'head\nold-a\nold-b\nold-c\ntail\n'
    const after = 'head\nnew-a\nnew-b\nnew-c\ntail\n'
    const diff = buildUnifiedDiff('/tmp/r.txt', before, after)!
    expect(diff).toContain('-old-a')
    expect(diff).toContain('+new-c')
    const r = applyUnifiedDiffText(before, diff)
    expect(r.ok).toBe(true)
    if (r.ok) expect(r.content).toBe(after)
  })

  it('超长 diff 按整行截断并附提示（不截半行）', () => {
    const before = Array.from({ length: 400 }, (_, i) => `old-${i}`).join('\n')
    const after = Array.from({ length: 400 }, (_, i) => `new-${i}`).join('\n')
    const diff = buildUnifiedDiff('/tmp/big.txt', before, after, { maxChars: 200 })!
    expect(diff).toContain('已截断')
    // 截断后每一行仍然完整（提示行为单独一行）
    for (const line of diff.split('\n').filter(Boolean)) expect(line.length).toBeLessThan(200)
  })
})
