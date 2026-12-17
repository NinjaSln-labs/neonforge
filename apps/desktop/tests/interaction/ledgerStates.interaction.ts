// 2026-12-17（ADR-030）：问题台账 7 态全部赋值 + 指标推导事件（task.started / task.written）。
//
// 语义（docs/decisions/030-*.md）：
// - 7 态由真实流程事实派生（problemStore.deriveProblemStatus）——待决策 kind / 方案确认位 /
//   运行中 / 交付包就绪 / 失败包；写入方 = MainWorkspace 的派生 effect（只改活动问题）。
// - 派生链：理解中（刚发消息，方案未确认）→ 方案待确认（方案卡 pending=plan）→
//   执行中（确认方案）→ 待你操作（授权卡 pending=approval）→ 执行中（批准后继续）→
//   已交付（交付包就绪）→ 已关闭（产物区确认关闭）。
// - 失败可恢复：回合失败（失败包出现）；重试成功回到理解中/执行中。
// - 指标事件：task.started（用户消息创建问题实例）、task.written（同一任务实例首次写入成功一次）。
import { test, expect, type Page } from '@playwright/test'
import { installMockBridge, chunk, toolCall } from './mockBridge'
import { startFromScratch, sendChat } from './scenarios'

interface CapturedEvent {
  type: string
  detail?: Record<string, unknown>
}

const meta = (page: Page) => page.locator('.nf-ledger__item .nf-ledger__meta')

const events = (page: Page): Promise<CapturedEvent[]> =>
  page.evaluate(
    () => (window as unknown as { __nfEvents?: CapturedEvent[] }).__nfEvents ?? [],
  ) as Promise<CapturedEvent[]>

test('7 态全流程：理解中 → 方案待确认 → 执行中 → 待你操作 → 执行中 → 已交付 → 已关闭', async ({
  page,
}) => {
  const h = await installMockBridge(page, {
    project: 'none',
    manualEmit: true,
    trustMode: 'strict',
    extraInit: `
      window.__nfEvents = [];
      bridge.timeline = { log: async (e) => { if (e) window.__nfEvents.push(e) } };
    `,
  })
  await startFromScratch(page)
  await sendChat(page, '做一个页面')

  // ① 理解中（刚创建，方案未确认）+ task.started 指标事件
  await expect(meta(page)).toContainText('理解中', { timeout: 10000 })
  await expect
    .poll(async () => (await events(page)).filter((e) => e.type === 'task.started').length, {
      timeout: 10000,
    })
    .toBe(1)

  // ② 方案卡 → 方案待确认
  await h.emit([
    toolCall.proposePlan('单页方案', [{ path: 'a.js', reason: '脚本' }], { goal: '做一个页面' }),
    chunk.done(),
  ])
  await expect(page.getByRole('button', { name: '确认执行' })).toBeVisible({ timeout: 10000 })
  await expect(meta(page)).toContainText('方案待确认', { timeout: 10000 })

  // ③ 确认执行 → 执行中
  await page.getByRole('button', { name: '确认执行' }).click()
  await expect(meta(page)).toContainText('执行中', { timeout: 10000 })

  // ④ 清单内写入（strict 档逐次授权）→ 授权卡待决策 → 待你操作
  await h.emit([toolCall.write('a.js', 'x'), chunk.done()])
  await expect(page.getByRole('button', { name: '允许执行', exact: true })).toBeVisible({
    timeout: 10000,
  })
  await expect(meta(page)).toContainText('待你操作', { timeout: 10000 })

  // ⑤ 允许执行 → 写入成功（task.written 一次）→ 续聊回合收口 → 已交付
  await page.getByRole('button', { name: '允许执行', exact: true }).click()
  await expect
    .poll(async () => (await events(page)).filter((e) => e.type === 'task.written').length, {
      timeout: 10000,
    })
    .toBe(1)
  await expect(meta(page)).toContainText('执行中', { timeout: 10000 })
  await expect(page.locator('.nf-msg__body--thinking').last()).toBeVisible({ timeout: 10000 })
  await h.emit([chunk.content('完成'), chunk.done()])
  await expect(meta(page)).toContainText('已交付', { timeout: 10000 })

  // ⑥ 产物区：无验收来源确认 → 确认问题关闭 → 已关闭
  await page.getByRole('button', { name: '产物' }).click()
  await expect(page.locator('.nf-delivery')).toBeVisible({ timeout: 10000 })
  await page.getByRole('checkbox', { name: /我确认本次没有验收来源/ }).check()
  await page.getByRole('button', { name: '确认问题关闭' }).click()
  await expect(meta(page)).toContainText('已关闭', { timeout: 10000 })

  // 指标事件载荷（ADR-030）：task.started / task.written 带 problemId（task.written 另带 file）
  const evs = await events(page)
  const started = evs.filter((e) => e.type === 'task.started')
  const written = evs.filter((e) => e.type === 'task.written')
  expect(started).toHaveLength(1)
  expect(started[0]?.detail).toMatchObject({ problemId: expect.any(String) })
  expect(written).toHaveLength(1)
  expect(written[0]?.detail).toMatchObject({
    problemId: started[0]?.detail?.problemId,
    file: '/test/a.js',
  })
})

test('失败可恢复：回合失败 → 失败可恢复；重试成功 → 回到理解中', async ({ page }) => {
  await installMockBridge(page, {
    project: 'none',
    script: [[chunk.content('好了'), chunk.done()]],
  })
  await startFromScratch(page)
  // 首轮 streamChat 直接失败（不走 mock 轮次——第二轮重试才消费 script[0]）
  await page.evaluate(() => {
    const g = (window as unknown as { neonforge: { gateway: Record<string, unknown> } }).neonforge
      .gateway
    const orig = g.streamChat as (...a: unknown[]) => Promise<unknown>
    let calls = 0
    g.streamChat = async (...a: unknown[]) => {
      calls += 1
      if (calls === 1) return { ok: false, error: 'service-error', errorType: 'service' }
      return orig.apply(g, a)
    }
  })
  await sendChat(page, '帮我做点事')
  await expect(meta(page)).toContainText('失败可恢复', { timeout: 10000 })

  // 重试（失败包按钮）→ 成功回合 → 方案未确认 → 理解中
  await page.locator('.nf-banner').getByRole('button', { name: '重试' }).click()
  await expect(meta(page)).toContainText('理解中', { timeout: 10000 })
})
