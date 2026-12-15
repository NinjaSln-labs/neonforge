// 2026-12-15（V1.5「状态栏分支 / 待审核 / 已暂存计数」）：
// 状态栏 = 状态 │ 分支 │ 项目名 │ [待审核 N 处] │ [已暂存 N 处]
// 语义（00-product-design.md §五）：
// - 分支名：git 读取成功且有 branch 才显示；非 git/失败 → 整段不渲染（不留假占位）。
// - 计数：N=0 不渲染（2026-11-29 审计 #3-18 的「不显示恒 0 假状态」裁定）；
//   待审核源 = changeset 中 status==='pending' 的项数（Flow 6 生产者上线后自然出现）；
//   已暂存计数通道已预留，V1 无暂存语义（D10 一体式）→ 恒不渲染。
import { test, expect, type Page } from '@playwright/test'
import { installMockBridge } from './mockBridge'
import { enterWorkspace } from './scenarios'

const statusbar = (page: Page) => page.locator('.nf-statusbar')

function changeSetWith(items: Array<{ id: string; status: string; path: string }>) {
  return {
    id: 'change-1',
    status: 'proposed',
    items: items.map((it) => ({
      id: it.id,
      path: it.path,
      status: it.status,
      baseHash: null,
      afterHash: null,
      snapshotRef: null,
    })),
    createdAt: '2026-12-15T00:00:00.000Z',
    updatedAt: '2026-12-15T00:00:00.000Z',
  }
}

test('有分支 → 状态栏显示分支名', async ({ page }) => {
  // extra 走 JSON 序列化（函数会丢）——替换 bridge 方法必须用 extraInit 源码逃生舱
  await installMockBridge(page, {
    project: 'open',
    // extraInit 与 bridge 同作用域，在 window.neonforge = bridge 之前执行——必须改 bridge.git
    extraInit: `bridge.git = { read: async (action) =>
      action === 'status'
        ? { ok: true, data: { branch: 'feat/status-bar', dirty: false, files: [] } }
        : { ok: true, data: [] } };`,
  })
  await enterWorkspace(page)
  await expect(statusbar(page)).toContainText('feat/status-bar', { timeout: 5000 })
})

test('非 git 项目（status 失败）→ 不显示分支段', async ({ page }) => {
  await installMockBridge(page, {
    project: 'open',
    extraInit: `bridge.git = { read: async () => ({ ok: false, error: '不是 Git 仓库' }) };`,
  })
  await enterWorkspace(page)
  // 分支段不渲染；项目名仍在（状态栏本体存在）
  await expect(statusbar(page)).not.toContainText('分支', { timeout: 5000 })
  await expect(statusbar(page)).toContainText('test')
})

test('changeset 有 pending 项 → 「待审核 N 处」；0 项不渲染', async ({ page }) => {
  await installMockBridge(page, {
    project: 'open',
    changeSet: changeSetWith([
      { id: 'i1', status: 'pending', path: 'a.js' },
      { id: 'i2', status: 'pending', path: 'b.js' },
      { id: 'i3', status: 'applied', path: 'c.js' },
    ]),
  })
  await enterWorkspace(page)
  await expect(statusbar(page)).toContainText('待审核 2 处', { timeout: 5000 })
})

test('changeset 无 pending 项 → 不渲染待审核段（防恒 0 假状态）', async ({ page }) => {
  await installMockBridge(page, {
    project: 'open',
    changeSet: changeSetWith([{ id: 'i1', status: 'applied', path: 'a.js' }]),
  })
  await enterWorkspace(page)
  await expect(statusbar(page)).not.toContainText('待审核', { timeout: 5000 })
})

test('无变更集（null）→ 不渲染待审核/已暂存段', async ({ page }) => {
  await installMockBridge(page, { project: 'open', changeSet: null })
  await enterWorkspace(page)
  await expect(statusbar(page)).not.toContainText('待审核', { timeout: 5000 })
  await expect(statusbar(page)).not.toContainText('已暂存', { timeout: 5000 })
})
