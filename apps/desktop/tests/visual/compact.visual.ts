import { test, expect } from '@playwright/test'
import { installVisualBridge } from './visualBridge'

// ticket 11（2026-12-04 ADR-022 F 更新）：Compaction——上下文用量提示（token 百分比）
// 旧版按「24 条消息」计数提示（与真实 100 条触发线不一致——虚假提示）；新版提示线 50% / 触发线 60%
test('压缩提示（上下文用量超提示线显示）', async ({ page }) => {
  await installVisualBridge(page, { demo: { compactUsagePct: 55 } })
  await page.goto('http://localhost:5175/')
  await expect(page.locator('.nf-start')).toBeVisible()
  await page.getByRole('button', { name: '打开已有项目' }).click()
  await expect(page.locator('.nf-compact')).toBeVisible()
  await expect(page.locator('.nf-compact')).toContainText('上下文已用约 55%')
  await expect(page.locator('.nf-chat')).toHaveScreenshot('compact-hint.png')
})

test('压缩提示（用量低于提示线不显示）', async ({ page }) => {
  await installVisualBridge(page, { demo: { compactUsagePct: 30 } })
  await page.goto('http://localhost:5175/')
  await expect(page.locator('.nf-start')).toBeVisible()
  await page.getByRole('button', { name: '打开已有项目' }).click()
  await expect(page.locator('.nf-compact')).toHaveCount(0)
})

test('压缩提示（已压缩态改述为「早期对话已压缩为摘要」）', async ({ page }) => {
  await installVisualBridge(page, { demo: { compactUsagePct: 20, compacted: true } })
  await page.goto('http://localhost:5175/')
  await expect(page.locator('.nf-start')).toBeVisible()
  await page.getByRole('button', { name: '打开已有项目' }).click()
  await expect(page.locator('.nf-compact')).toContainText('已压缩为摘要')
})
