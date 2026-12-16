// ADR-029（非技术视图）L3：工程 Tab 内「代码视图 / 页面视图」切换 + 页面卡片 + 蓝点。
// mockBridge 的 listDir 忽略路径——用 extraInit 覆盖成按路径返回（与既有 L3 的做法一致）。
import { test, expect, type Page } from '@playwright/test'
import { installMockBridge } from './mockBridge'
import { enterWorkspace } from './scenarios'

const projectTree = {
  '/test': [
    { name: 'index.html', path: '/test/index.html', kind: 'file' },
    { name: 'README.md', path: '/test/README.md', kind: 'file' },
    { name: 'app.js', path: '/test/app.js', kind: 'file' },
  ],
}

async function openProjectTab(page: Page) {
  await enterWorkspace(page)
  await page.waitForTimeout(250)
}

test('页面视图：HTML 页面 → 卡片（标题来自 <title>）→ 点击卡片打开文件并切回代码视图', async ({
  page,
}) => {
  await installMockBridge(page, {
    project: 'open',
    fileContents: { '/test/index.html': '<html><head><title>首页</title></head></html>' },
    extraInit: `
      const tree = ${JSON.stringify(projectTree)};
      bridge.workspace.listDir = async (p) => tree[p] || [];
    `,
  })
  await openProjectTab(page)
  await page.getByRole('tab', { name: /页面视图/ }).click()
  const card = page.locator('.nf-pagecard')
  await expect(card).toHaveCount(1)
  await expect(card).toContainText('首页')
  // 点击卡片 → 打开该文件（切回代码视图后查看器可见该路径）
  await card.click()
  await expect(page.getByRole('tab', { name: /代码视图/ })).toHaveAttribute('aria-selected', 'true')
})

test('无 HTML 项目 → 页面视图空态（不造假卡片）', async ({ page }) => {
  await installMockBridge(page, {
    project: 'open',
    extraInit: `
      const tree = ${JSON.stringify({
        '/test': [{ name: 'app.js', path: '/test/app.js', kind: 'file' }],
      })};
      bridge.workspace.listDir = async (p) => tree[p] || [];
    `,
  })
  await openProjectTab(page)
  await page.getByRole('tab', { name: /页面视图/ }).click()
  await expect(page.locator('.nf-pagecard')).toHaveCount(0)
  await expect(page.locator('.nf-pages__empty')).toContainText('还没有页面')
})

test('变更集含该页面（applied）→ 蓝点出现；不含 → 无蓝点', async ({ page }) => {
  await installMockBridge(page, {
    project: 'open',
    fileContents: { '/test/index.html': '<title>首页</title>' },
    changeSet: {
      id: 'cs-1',
      status: 'applied',
      items: [
        {
          id: 'i1',
          path: '/test/index.html',
          status: 'applied',
          baseHash: null,
          afterHash: null,
          snapshotRef: null,
        },
      ],
      createdAt: '2026-12-16T00:00:00.000Z',
      updatedAt: '2026-12-16T00:00:00.000Z',
    },
    extraInit: `
      const tree = ${JSON.stringify(projectTree)};
      bridge.workspace.listDir = async (p) => tree[p] || [];
    `,
  })
  await openProjectTab(page)
  await page.getByRole('tab', { name: /页面视图/ }).click()
  await expect(page.locator('.nf-pagecard__dot')).toHaveCount(1)
  await expect(page.locator('.nf-pagecard')).toContainText('搭档改过')

  // 反向：变更项为 rejected（用户拒绝过）→ 不算「搭档改过」，无蓝点
  // （负对照锚点：撤 changedPathsFrom 的状态过滤 → 这里会转红）
  const page2 = await page.context().newPage()
  await installMockBridge(page2, {
    project: 'open',
    fileContents: { '/test/index.html': '<title>首页</title>' },
    changeSet: {
      id: 'cs-rej',
      status: 'rejected',
      items: [
        {
          id: 'i-rej',
          path: '/test/index.html',
          status: 'rejected',
          baseHash: null,
          afterHash: null,
          snapshotRef: null,
        },
      ],
      createdAt: '2026-12-16T00:00:00.000Z',
      updatedAt: '2026-12-16T00:00:00.000Z',
    },
    extraInit: `
      const tree = ${JSON.stringify(projectTree)};
      bridge.workspace.listDir = async (p) => tree[p] || [];
    `,
  })
  await openProjectTab(page2)
  await page2.getByRole('tab', { name: /页面视图/ }).click()
  await expect(page2.locator('.nf-pagecard')).toHaveCount(1)
  await expect(page2.locator('.nf-pagecard__dot')).toHaveCount(0)
  await page2.close()
})
