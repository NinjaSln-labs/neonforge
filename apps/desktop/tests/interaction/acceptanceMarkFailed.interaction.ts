// 2026-11-29 审计修复（P1-3-16）：`failed` 验收项生产不可达。
// UI 只有「通过」（勾选）与「豁免」，但门禁会读 failed（→ verdict=failed），
// markFailed 领域函数与 acceptance:mark IPC 都早就支持——只是没有入口。
import { test, expect } from '@playwright/test'
import { installMockBridge } from './mockBridge'
import { enterWorkspace } from './scenarios'

const RECORD = {
  id: 'acc1',
  source: 'plan-verification',
  createdAt: '2026-11-29T00:00:00.000Z',
  updatedAt: '2026-11-29T00:00:00.000Z',
  items: [{ id: 'i1', label: '拼写已修正', status: 'pending' }],
}

test('验收项可标记「未通过」（failed 生产可达）', async ({ page }) => {
  const h = await installMockBridge(page, {
    project: 'open',
    captureAcceptanceMark: true,
    acceptanceRecord: RECORD,
    demo: {
      delivery: {
        status: 'delivered',
        summary: '完成了任务',
        artifacts: ['a.txt'],
        acceptance: [],
        nextSteps: [],
      },
    },
  })
  await enterWorkspace(page)
  await page.getByRole('button', { name: '产物' }).click()

  const btn = page.getByRole('button', { name: '标记未通过：拼写已修正' })
  await expect(btn).toBeVisible({ timeout: 10000 })
  await btn.click()

  // 关键：确实以 status=failed 调用了 acceptance:mark
  const calls = await h.markCalls()
  expect(calls).toHaveLength(1)
  expect(calls[0]).toMatchObject({ itemId: 'i1', status: 'failed' })
})
