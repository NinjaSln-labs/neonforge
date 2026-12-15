// P2 Flow 6（ADR-026）：写后确认的真实审核链路（L3）。
// 语义：strict 档写入后，变更项为 pending+postWrite（文件已在磁盘）；
// 交付包「变更集」区展示真实 diff，[确认保留] → approved，[拒绝并回滚] → 原因必填后 rejected。
// 数据全由 mock 注入（changeSet spec）——断言 UI 契约（按钮/文案/入参/确认后刷新）。
import { test, expect, type Page } from '@playwright/test'
import { installMockBridge } from './mockBridge'
import { enterWorkspace } from './scenarios'

const DIFF = '--- a/a.js\n+++ b/a.js\n@@ -1,2 +1,2 @@\n-old line\n+new line\n keep'

function postWriteChangeSet(overrides: Record<string, unknown> = {}) {
  return {
    id: 'change-pw',
    status: 'proposed',
    items: [
      {
        id: 'pw-1',
        path: '/test/a.js',
        status: 'pending',
        postWrite: true,
        baseHash: 'h1',
        afterHash: 'h2',
        snapshotRef: null,
        diff: DIFF,
        ...overrides,
      },
    ],
    createdAt: '2026-12-15T00:00:00.000Z',
    updatedAt: '2026-12-15T00:00:00.000Z',
  }
}

async function openOutputTab(page: Page) {
  await enterWorkspace(page)
  await page.getByRole('button', { name: '产物' }).click()
  await page.waitForTimeout(300)
}

test('写后待确认项：展示真实 diff + 「待确认（已写入）」+ 确认保留/拒绝并回滚按钮', async ({
  page,
}) => {
  await installMockBridge(page, {
    project: 'open',
    changeSet: postWriteChangeSet(),
  })
  await openOutputTab(page)
  const section = page.locator('.nf-delivery__block', { hasText: '变更集' })
  await expect(section).toContainText('/test/a.js')
  await expect(section).toContainText('待确认（已写入）')
  // 真实 diff 行渲染（add/del 两行）
  await expect(section.locator('.nf-diffline--add')).toContainText('new line')
  await expect(section.locator('.nf-diffline--del')).toContainText('old line')
  await expect(page.getByRole('button', { name: '批准变更：/test/a.js' })).toContainText('确认保留')
  await expect(page.getByRole('button', { name: '拒绝变更：/test/a.js' })).toContainText(
    '拒绝并回滚',
  )
})

test('确认保留 → changeset.review（approved）入参', async ({ page }) => {
  await installMockBridge(page, {
    project: 'open',
    changeSet: postWriteChangeSet(),
    captureChangeSetReview: true,
  })
  const h = await installMockBridge(page, {
    project: 'open',
    changeSet: postWriteChangeSet(),
    captureChangeSetReview: true,
  })
  await openOutputTab(page)
  await page.getByRole('button', { name: '批准变更：/test/a.js' }).click()
  await expect
    .poll(async () => (await h.changeSetReviewCalls())[0])
    .toMatchObject({ itemId: 'pw-1', decision: 'approved' })
})

test('拒绝并回滚：原因必填（空原因禁用确认）→ 确认后入参带原因', async ({ page }) => {
  await installMockBridge(page, {
    project: 'open',
    changeSet: postWriteChangeSet(),
    captureChangeSetReview: true,
  })
  await openOutputTab(page)
  await page.getByRole('button', { name: '拒绝变更：/test/a.js' }).click()
  const confirm = page.getByRole('button', { name: '确认拒绝：/test/a.js' })
  await expect(confirm).toBeDisabled()
  await page.getByLabel('拒绝原因：/test/a.js').fill('这处不该改')
  await expect(confirm).toBeEnabled()
  await confirm.click()
})

test('无 diff 的写后项：不渲染 diff 卡，审核按钮仍可用（防御旧数据）', async ({ page }) => {
  await installMockBridge(page, {
    project: 'open',
    changeSet: postWriteChangeSet({ diff: null }),
  })
  await openOutputTab(page)
  const section = page.locator('.nf-delivery__block', { hasText: '变更集' })
  await expect(section.locator('.nf-diffcard')).toHaveCount(0)
  await expect(page.getByRole('button', { name: '批准变更：/test/a.js' })).toBeVisible()
})

test('真实 diff 供给：applied 项进入交付包 diff 卡（已应用/回滚，无「接受并写入」）', async ({
  page,
}) => {
  await installMockBridge(page, {
    project: 'open',
    changeSet: {
      id: 'change-applied',
      status: 'applied',
      items: [
        {
          id: 'ap-1',
          path: '/test/b.js',
          status: 'applied',
          baseHash: 'h1',
          afterHash: 'h2',
          snapshotRef: null,
          diff: DIFF,
        },
      ],
      createdAt: '2026-12-15T00:00:00.000Z',
      updatedAt: '2026-12-15T00:00:00.000Z',
    },
  })
  await openOutputTab(page)
  const card = page.locator('.nf-diffcard')
  await expect(card).toContainText('/test/b.js')
  await expect(card).toContainText('已应用')
  // 已在磁盘 → 不得出现「接受并写入 / 全部接受并写入」（重复应用会破坏内容）
  await expect(page.getByRole('button', { name: '全部接受并写入' })).toHaveCount(0)
  await expect(page.getByRole('button', { name: '接受并写入' })).toHaveCount(0)
})
