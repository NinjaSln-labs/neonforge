// 2026-12-01 全量审计 D-12：总回合软上限（T4）必须接得到生产。
//
// 原实现：detectUnproductiveDialogue 的唯一生产调用点只传 state，turnCount 恒为 0
// → T4 分支永不触发。长任务链到 runChat 的 `depth > 40` 保护时**静默停摆**：
// working 置回「就绪」，用户和模型都不知道为什么停（spec 承诺的「触发强制澄清，
// 避免无限循环」从未发生）。
//
// 修法：调用点传入本任务链已发生的模型回合数（depth）——第 40 回合由领域层给出
// forced-clarify，弹强制澄清卡把决定权交还用户。
//
// 构造：模型每轮都调只读 read（read 不在重复检测名单里，链会自然走到底），
// 40 轮 × ~500ms（maybeContinue 轮询间隔）≈ 20s；超时放宽到 120s。
import { test, expect } from '@playwright/test'
import { installMockBridge, chunk, toolCall } from './mockBridge'
import { startFromScratch } from './scenarios'

test('D-12：任务链到第 40 回合 → 强制澄清卡（T4），不是静默停摆', async ({ page }) => {
  test.setTimeout(120_000)
  const h = await installMockBridge(page, {
    project: 'open',
    // 每轮一个只读工具调用——read 豁免重复检测（模型合理排查），链不会被死循环保护提前掐断
    defaultRound: [toolCall.read('/test/a.txt'), chunk.done()],
    executeResults: { read: { ok: true, data: 'x' } },
    extraInit: `
      window.__nfDialog = [];
      bridge.timeline = { log: async (e) => { if (e && e.type === 'dialogue.forced_clarify') window.__nfDialog.push(e); } };
    `,
  })
  await startFromScratch(page, '做一个番茄钟页面')
  const input = page.locator('.nf-chat__input textarea')
  await input.fill('继续')
  await input.press('Meta+Enter')

  // 修复后：第 40 回合弹强制澄清卡；修复前：链在第 40 轮后静默结束，永远等不到卡
  await expect(page.locator('.nf-forcedcard')).toBeVisible({ timeout: 90_000 })
  // 事件载荷与 D-7 的包装边界一致：pending 为 none → underlying=goal（协商型）
  const dialog =
    (await h.readCapture<Array<{ type: string; detail?: Record<string, unknown> }>>(
      '__nfDialog',
    )) ?? []
  expect(dialog.length).toBeGreaterThan(0)
  expect(dialog[0].detail).toEqual({ underlying: 'goal' })
})
