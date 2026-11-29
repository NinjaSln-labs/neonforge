// 2026-11-30 审计修复（P1-3-6）：停止按钮必须让 main 中止在途 HTTP。
// 单元层（mainEmitters）证明了「cancelStream → 真 abort」；这里证明另一半——
// 用户点停止时 renderer **确实调用了** cancelStream（原实现只丢弃后续 chunk）。
import { test, expect } from '@playwright/test'
import { installMockBridge, chunk } from './mockBridge'
import { sendChat, startFromScratch } from './scenarios'

test('点停止 → 调用 gateway.cancelStream（真正中止），不只是丢弃 chunk', async ({ page }) => {
  const h = await installMockBridge(page, { project: 'none', manualEmit: true })
  await startFromScratch(page)
  await sendChat(page, '随便做点什么')

  // 流开着不回 done——按钮才有意义
  await h.emit([chunk.content('先写一半……')])
  await expect(page.locator('button[aria-label="停止搭档当前工作"]')).toBeVisible({
    timeout: 10000,
  })

  const before = await page.evaluate(
    () => (window as unknown as { __nfCancelStreamCalls?: number }).__nfCancelStreamCalls ?? 0,
  )
  await page.locator('button[aria-label="停止搭档当前工作"]').click()

  await expect
    .poll(
      async () =>
        page.evaluate(
          () =>
            (window as unknown as { __nfCancelStreamCalls?: number }).__nfCancelStreamCalls ?? 0,
        ),
      { timeout: 10000 },
    )
    .toBeGreaterThan(before)

  // 停止后状态栏回到就绪（stopGeneration 收尾），不是「搭档处理中」
  await expect(page.locator('button[aria-label="停止搭档当前工作"]')).toHaveCount(0, {
    timeout: 10000,
  })
})
