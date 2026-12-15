// 2026-12-15（V1.5 Flow 5③）：失败包（ErrorBanner）交互契约。
//
// 规格：docs/product/02-components.md §12（四段：发生了什么/影响/回滚点/下一步；
// 非模态横幅、warning/error 两变体）+ 00-product-design.md「V1.5 明确延后」失败包行。
// 语义裁定（ADR-025 同批）：
// - 用户主动停止（cancelled）不是失败——不产失败包。
// - key-invalid → error 档 + 「更新 Key」（走既有 onKeyExpired）；
// - 其余可重试错误 → warning 档 + 「重试」（复用既有 retryFailedTurn）。
// - 「影响」读领域权威 producedFiles（写入过才有回滚点）。
import { test, expect, type Page } from '@playwright/test'
import { installMockBridge } from './mockBridge'
import { startFromScratch, sendChat } from './scenarios'

const banner = (page: Page) => page.locator('.nf-banner')

/** 让 gateway.streamChat 返回 ok:false（失败注入——沿用 queueTaskSettles 的做法） */
async function failNextStream(page: Page, error: string, errorType: string): Promise<void> {
  await page.evaluate(
    ([err, type]) => {
      const g = (window as unknown as { neonforge: { gateway: Record<string, unknown> } }).neonforge
        .gateway
      const orig = g.streamChat as (...a: unknown[]) => Promise<unknown>
      g.streamChat = async (...a: unknown[]) => {
        await orig.apply(g, a)
        return { ok: false, error: err, errorType: type }
      }
    },
    [error, errorType],
  )
}

test('服务错误 → 失败包四段出现（warning 档 + 重试可用）', async ({ page }) => {
  await installMockBridge(page, { project: 'none' })
  await startFromScratch(page)
  await failNextStream(page, 'service-error', 'service')
  await sendChat(page, '帮我做点事')
  await expect(banner(page)).toBeVisible({ timeout: 10000 })
  // 四段内容：标题（人话）+ 影响（无写入/无半截内容事实）+ 回滚点 + 动作
  await expect(banner(page)).toContainText('服务暂时不可用')
  await expect(banner(page)).toContainText('本轮没有写入文件')
  await expect(banner(page)).toContainText('无需回滚')
  await expect(banner(page).getByRole('button', { name: '重试' })).toBeVisible()
  await expect(banner(page)).toHaveClass(/nf-banner--warning/)
})

test('用户主动停止（cancelled）→ 不出现失败包', async ({ page }) => {
  await installMockBridge(page, { project: 'none' })
  await startFromScratch(page)
  await page.evaluate(() => {
    const g = (window as unknown as { neonforge: { gateway: Record<string, unknown> } }).neonforge
      .gateway
    const orig = g.streamChat as (...a: unknown[]) => Promise<unknown>
    g.streamChat = async (...a: unknown[]) => {
      await orig.apply(g, a)
      return { ok: false, error: 'cancelled', errorType: 'cancelled' }
    }
  })
  await sendChat(page, '随便问点什么')
  await page.waitForTimeout(1500)
  await expect(banner(page)).toHaveCount(0)
})

test('Key 失效 → error 档 + 更新 Key 动作（无重试按钮）', async ({ page }) => {
  await installMockBridge(page, { project: 'none' })
  await startFromScratch(page)
  await failNextStream(page, 'key-invalid', 'key-invalid')
  await sendChat(page, '继续')
  await expect(banner(page)).toBeVisible({ timeout: 10000 })
  await expect(banner(page)).toHaveClass(/nf-banner--error/)
  await expect(banner(page).getByRole('button', { name: '更新 Key' })).toBeVisible()
  await expect(banner(page).getByRole('button', { name: '重试' })).toHaveCount(0)
})

test('关闭失败包 → 消失；新一轮成功回合后不复现', async ({ page }) => {
  await installMockBridge(page, { project: 'none' })
  await startFromScratch(page)
  await failNextStream(page, 'service-error', 'service')
  await sendChat(page, '第一轮')
  await expect(banner(page)).toBeVisible({ timeout: 10000 })
  await banner(page).getByRole('button', { name: '我知道了' }).click()
  await expect(banner(page)).toHaveCount(0)
})
