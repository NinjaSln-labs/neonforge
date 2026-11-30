// P2：`.nf-bak` 快照文件不得出现在文件树里（2026-11-30 全量审计 P2）
//
// write/edit 的写前快照落在 `<file>.nf-bak`，与源文件同目录。文件树/`@mention`/预热前缀
// 都从 listDir 取数——快照文件混进去等于把「内部实现细节」当成项目产物展示给用户，
// 用户也可能误点打开甚至编辑它（下次回滚会把编辑过的快照当基线恢复）。
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'

vi.mock('electron', () => ({
  app: { getPath: () => '/tmp/nf-unit-workspace' },
  dialog: { showOpenDialog: vi.fn() },
  BrowserWindow: { getAllWindows: () => [] },
}))

const { WorkspaceService } = await import('../../src/main/workspace')

const TMP = '/tmp/nf-unit-workspace-tree'

describe('P2：文件树过滤内部快照文件', () => {
  let ws: InstanceType<typeof WorkspaceService>
  beforeEach(() => {
    mkdirSync(TMP, { recursive: true })
    ws = new WorkspaceService()
  })
  afterEach(() => {
    rmSync(TMP, { recursive: true, force: true })
  })

  it('源文件可见，`.nf-bak` 快照不可见', () => {
    writeFileSync(path.join(TMP, 'index.html'), '<h1>x</h1>')
    writeFileSync(path.join(TMP, 'index.html.nf-bak'), '<h1>old</h1>')
    const names = ws.listDir(TMP).map((e) => e.name)
    expect(names).toContain('index.html')
    // 负对照：去掉过滤 → 快照文件名出现 → 本断言红
    expect(names).not.toContain('index.html.nf-bak')
  })

  it('正常文件名不受影响（名字里出现 bak 但不是快照后缀）', () => {
    writeFileSync(path.join(TMP, 'backup-notes.md'), 'x')
    writeFileSync(path.join(TMP, 'bakeware.txt'), 'x')
    const names = ws.listDir(TMP).map((e) => e.name)
    expect(names).toContain('backup-notes.md')
    expect(names).toContain('bakeware.txt')
  })
})
