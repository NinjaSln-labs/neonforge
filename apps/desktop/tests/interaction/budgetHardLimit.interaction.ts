// 2026-11-29 审计修复（P1-3-7）：预算硬限制被自动续聊绕过。
//
// 两处绕过：
//   1. `send()` 里的检查套了 `if (!silent)`，而所有自动续聊（StuckDetector/证据对账/
//      协议引导）都以 silent 发送
//   2. **更根本的**：工具链续聊走 `maybeContinue` → 直接 `runChat` 递归，从不经过
//      `send()`——即使不看 silent，多轮工具调用也无视「达阈值暂停」
import { test, expect } from '@playwright/test'
import { installMockBridge, chunk, toolCall } from './mockBridge'
import { startFromScratch, sendChat } from './scenarios'

const REACHED = {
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
}

// mockBridge 的 `extra` 走 JSON.stringify（函数会被丢掉），`extraInit` 又跑在
// `window.neonforge = bridge` 之前。做法：extra 传**数据**占个位，extraInit 里
// 在同作用域用闭包把它包成函数——addInitScript 的源码在 bridge 装配前就定义了函数，
// 调用时机却在页面运行后，所以能读到最终挂上去的数据。
const budgetData = { reached: REACHED }
const budgetInit = `
  bridge.budget = {
    get: async () => (${JSON.stringify(budgetData)}.reached),
    set: async () => ({ ok: true }),
  };
`

test('预算达阈值 → 用户发送被拦（既有行为不回归）', async ({ page }) => {
  await installMockBridge(page, {
    project: 'none',
    manualEmit: true,
    extra: budgetData,
    extraInit: budgetInit,
  })
  await startFromScratch(page)
  await sendChat(page, '你好')
  await expect(page.locator('.nf-statusbar')).toContainText('预算已达阈值', { timeout: 10000 })
})

test('预算达阈值 → 工具链续聊被拦（真正的绕过点：不走 send）', async ({ page }) => {
  const h = await installMockBridge(page, { project: 'none', manualEmit: true })
  await startFromScratch(page)
  await sendChat(page, '做个东西')
  await h.emit([chunk.tool('propose_goal', { statement: '做东西' }), chunk.done()])
  await expect(page.getByRole('button', { name: '确认目标' })).toBeVisible({ timeout: 10000 })
  await page.getByRole('button', { name: '确认目标' }).click()
  await expect(
    page.locator('.nf-msg--assistant .nf-msg__body').filter({ hasText: '搭档处理中' }),
  ).toBeVisible({ timeout: 5000 })
  await h.emit([
    chunk.tool('propose_plan', { summary: '单页', files: [{ path: '/test/a.ts', reason: 'x' }] }),
    chunk.done(),
  ])
  await expect(page.getByRole('button', { name: '确认执行' })).toBeVisible({ timeout: 10000 })
  await page.getByRole('button', { name: '确认执行' }).click()
  await page.waitForTimeout(300)

  // 让预算在工具链中途「达阈值」——此后续聊应被拦
  await page.evaluate((reached) => {
    const w = window as unknown as { neonforge: { budget: { get: () => Promise<unknown> } } }
    w.neonforge.budget.get = async () => reached
  }, REACHED)

  await h.emit([toolCall.bash('echo hi'), chunk.done()])
  // 续聊被拦：状态栏出现预算提示，且不再进入「搭档处理中」
  await expect(page.locator('.nf-statusbar')).toContainText('预算已达阈值', { timeout: 10000 })
  await expect(page.locator('.nf-statusbar')).not.toContainText('搭档处理中')
})
