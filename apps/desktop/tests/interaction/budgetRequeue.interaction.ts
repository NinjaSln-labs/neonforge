// 2026-11-30 全量审计 P1-18：预算闸门不能吞掉用户已输入的文字
//
// `flushPendingSend` 从队列 shift() 取出排队消息 → setTimeout 调 send({queued:true}) →
// send 里预算达阈值直接 return。用户打的那句话既不进气泡，也不回输入框——永久消失。
//
// 修复后：被闸门拦下的排队消息放回队首，并回填到输入框（可见兜底）。
// 卡按钮文案（fromCard）不回填——那不是用户草稿。
import { test, expect } from '@playwright/test'
import { installMockBridge, chunk } from './mockBridge'
import { startFromScratch, sendChat } from './scenarios'

// bridge.budget.get 读一个页面级可变标志：测试在回合中途把它翻成「已达阈值」，
// 就能精确命中「排队消息 flush 时撞上闸门」这个时序。
const init = `
  window.__nfReached = false
  bridge.budget = {
    get: async () => (window.__nfReached ? ${JSON.stringify({
      settings: { limitUsd: 1, pauseOnReach: true },
      summary: {
        entries: 1,
        promptTokens: 0,
        completionTokens: 0,
        reasoningTokens: 0,
        totalTokens: 0,
        cost: 1.5,
        unknownCostEntries: 0,
        usageUnknownEntries: 0,
        cacheHitRate: null,
      },
      state: { limit: 1, spent: 1.5, reached: true },
    })} : {
      settings: { limitUsd: 100, pauseOnReach: true },
      summary: {
        entries: 1,
        promptTokens: 0,
        completionTokens: 0,
        reasoningTokens: 0,
        totalTokens: 0,
        cost: 0,
        unknownCostEntries: 0,
        usageUnknownEntries: 0,
        cacheHitRate: null,
      },
      state: { limit: 100, spent: 0, reached: false },
    }),
    set: async () => ({ ok: true }),
  };
`

test('P1-18：预算闸门拦下排队消息 → 文字回到输入框（不静默丢失）', async ({ page }) => {
  const h = await installMockBridge(page, {
    project: 'none',
    manualEmit: true,
    extraInit: init,
  })
  await startFromScratch(page)

  // 第一回合进行中（模型「搭档处理中」）
  await sendChat(page, '做个东西')
  await expect(
    page.locator('.nf-msg--assistant .nf-msg__body').filter({ hasText: '搭档处理中' }),
  ).toBeVisible({ timeout: 10000 })

  // 用户在第一回合进行中输入第二条 → 入队（不打断）
  const input = page.locator('.nf-chat__input textarea')
  await input.fill('第二条：请加导出')
  await input.press('Meta+Enter')

  // 打开闸门：这条排队消息 flush 时会被预算拦下
  await page.evaluate(() => {
    ;(window as unknown as { __nfReached: boolean }).__nfReached = true
  })

  // 结束第一回合 → finally flush → 闸门拦下
  await h.emit([chunk.content('第一回合结束。'), chunk.done()])

  // 断言：状态栏提示预算，且用户文字回到输入框（修复前这里是空的——消息已 shift + return）
  await expect(page.locator('.nf-statusbar')).toContainText('预算已达阈值', { timeout: 10000 })
  await expect(input).toHaveValue(/第二条：请加导出/, { timeout: 10000 })
})
