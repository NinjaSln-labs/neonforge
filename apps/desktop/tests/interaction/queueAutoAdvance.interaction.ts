// 2026-12-15（V1.5 Flow 7）：队列自动推进 + 审核暂停（ADR-025）。
//
// 语义（docs/decisions/025-*.md）：
// - 回合收口且本回合就是队列任务（startedQueueEntryRef 有值）时：
//   失败 → 停；成功但存在待决策（确认卡/授权卡）→ 审核暂停；成功且无待决策 → 自动起队首 queued。
// - pendingDecision 取自**收口瞬间**的领域 pending（useChatEngine emitTurnSettled），
//   不是推进时再读——否则排队的后继回合已把 pending 改写成 'none'。
// - 手动对话回合（不来自队列）不推进；paused 跳过。
//
// chunk 投递约定（mock 的 streamChat 与 manualEmit 的关系，见 tests/interaction/mockBridge.ts:452-463）：
// streamChat 每次调用会把回调**重绑**到 __emit——同一时刻只有一个活跃流。
// 自动推进开了第二回合后，__emit 已指向第二回合；再 emit 第一回合的 done 会错投到第二回合。
// 因此「自动推进」用例只 emit 到第一回合收口（finish 走 done 之前），第二回合不做 chunk 断言。
import { test, expect, type Page } from '@playwright/test'
import { installMockBridge, chunk } from './mockBridge'
import { startFromScratch, sendChat, mergedPlanProposeLines } from './scenarios'

const twoTasks = (secondStatus = 'queued') => [
  {
    id: 'q1',
    title: '第一条队列任务',
    status: 'queued',
    position: 0,
    createdAt: '2026-12-15T00:00:00.000Z',
    updatedAt: '2026-12-15T00:00:00.000Z',
  },
  {
    id: 'q2',
    title: '第二条队列任务',
    status: secondStatus,
    position: 1,
    createdAt: '2026-12-15T00:00:00.000Z',
    updatedAt: '2026-12-15T00:00:00.000Z',
  },
]

const finishCalls = (page: Page) =>
  page.evaluate(
    () =>
      (
        window as unknown as {
          __nfQueueFinishCalls?: Array<{ outcome: string; entryId: string }>
        }
      ).__nfQueueFinishCalls ?? [],
  )

async function startFirstQueuedTask(page: Page): Promise<void> {
  await page.getByRole('button', { name: '任务', exact: true }).click()
  const start = page.getByRole('button', { name: '开始' }).first()
  await expect(start).toBeVisible({ timeout: 10000 })
  await start.click()
  await expect(page.locator('.nf-chat__input textarea')).toBeVisible({ timeout: 10000 })
}

/** 手动推流会与「回合启动」竞态：__emit 由 streamChat 回调重绑，点击后立刻 emit 可能投到
 *  尚未绑定的回调（或绑定错误）。既有基建的约定是等流式占位（thinking 呼吸块）出现再 emit
 *  （见 factory.self / timelineTlogPayloads）。 */
async function waitStreaming(page: Page, timeout = 10000): Promise<void> {
  await expect(page.locator('.nf-msg__body--thinking').first()).toBeVisible({ timeout })
}

/** 等第一条收口（finish(completed) for q1）——自动推进链路的前提 */
async function waitFirstSettled(page: Page): Promise<void> {
  await expect
    .poll(async () => (await finishCalls(page)).filter((c) => c.entryId === 'q1').at(-1)?.outcome, {
      timeout: 20000,
    })
    .toBe('completed')
}

test('成功且无待决策 → 自动起队首 queued（两条任务各自收口）', async ({ page }) => {
  const h = await installMockBridge(page, {
    project: 'none',
    manualEmit: true,
    queueEntries: twoTasks('queued'),
    capture: { chatCount: true },
  })
  await startFromScratch(page)
  await startFirstQueuedTask(page)
  await waitStreaming(page)
  // 第一回合：纯文本回复、无工具、无决策点
  await h.emit([chunk.content('第一条完成'), chunk.done()])
  await waitFirstSettled(page)
  // 自动推进 → queue.start(q2)
  await expect
    .poll(async () => (await h.queueStartCalls()).at(-1)?.entryId, { timeout: 10000 })
    .toBe('q2')
  // 自动推进也真的发起了第二回合的流：streamChat 共 2 次（首启 1 + 自动推进 1）
  await expect.poll(() => h.chatCount(), { timeout: 10000 }).toBe(2)
  // 对话区出现两条「你」消息 = 第二回合确实由产品自行发起（无需点「开始」）
  await expect(page.locator('.nf-msg--user')).toHaveCount(2, { timeout: 10000 })
})

test('成功但方案卡待决策 → 审核暂停（不推进，直到用户解决后的下一次收口）', async ({ page }) => {
  // 本轮用轮次表驱动（script），不走 manualEmit：卡渲染需要 streamChat 返回后由 mock 按轮次
  // 自动推 chunk——这里要验证的是「收口时的 pending 快照」，不是手动推流时序。
  const h = await installMockBridge(page, {
    project: 'none',
    queueEntries: twoTasks('queued'),
    capture: { chatCount: true },
    // 第二轮（用户点确认执行后）：必须带内容——空响应会被 treat 为 empty-response 并自动重试，
    // 重试耗尽后回合以 error 收口，自动推进按「失败即停」短路，测不到审核暂停的恢复路径。
    script: [
      mergedPlanProposeLines('第一条任务目标', ['a.js（脚本）'])[0],
      [chunk.content('好的，按方案执行。'), chunk.done()],
    ],
  })
  await startFromScratch(page)
  await startFirstQueuedTask(page)
  await expect(page.locator('button', { hasText: '确认执行' }).first()).toBeVisible({
    timeout: 10000,
  })
  await waitFirstSettled(page)
  // 审核暂停：q2 不得被自动起跑
  await page.waitForTimeout(1000)
  expect(await h.queueStartCalls()).toEqual([{ sessionId: expect.any(String), entryId: 'q1' }])
  expect(await h.chatCount()).toBe(1)
  // 用户点「确认执行」→ 本回合再次收口（成功且 pending 已清）→ 此次才推进
  await page.locator('button', { hasText: '确认执行' }).first().click()
  await expect
    .poll(async () => (await h.queueStartCalls()).at(-1)?.entryId, { timeout: 10000 })
    .toBe('q2')
})

test('失败 → 不推进（余项保持 queued）', async ({ page }) => {
  const h = await installMockBridge(page, {
    project: 'none',
    manualEmit: true,
    queueEntries: twoTasks('queued'),
  })
  await startFromScratch(page)
  // 回合失败：gateway 返回 ok:false（沿用 queueTaskSettles 的注入方式）
  await page.evaluate(() => {
    const g = (window as unknown as { neonforge: { gateway: Record<string, unknown> } }).neonforge
      .gateway
    const orig = g.streamChat as (...a: unknown[]) => Promise<unknown>
    g.streamChat = async (...a: unknown[]) => {
      await orig.apply(g, a)
      return { ok: false, error: 'service-error', errorType: 'service' }
    }
  })
  await startFirstQueuedTask(page)
  // 失败路径：streamChat 直接返回 ok:false —— 占位不会停在 thinking 态（goto error 即时），
  // 不能等 .nf-msg__body--thinking；直接等收口标记
  await expect.poll(async () => (await finishCalls(page)).at(-1)?.outcome).toBe('failed')
  await page.waitForTimeout(1000)
  expect(await h.queueStartCalls()).toEqual([{ sessionId: expect.any(String), entryId: 'q1' }])
})

test('paused 跳过：队首 paused 时推进下一条 queued', async ({ page }) => {
  const h = await installMockBridge(page, {
    project: 'none',
    manualEmit: true,
    queueEntries: twoTasks('paused'),
  })
  await startFromScratch(page)
  await startFirstQueuedTask(page)
  await waitStreaming(page)
  await h.emit([chunk.content('完成'), chunk.done()])
  await waitFirstSettled(page)
  // q2 是 paused——不得被自动起跑
  await page.waitForTimeout(1000)
  expect(await h.queueStartCalls()).toEqual([{ sessionId: expect.any(String), entryId: 'q1' }])
  // 但 q2 仍在（没被取消）——paused 只是跳过
  const list = await page
    .evaluate(async () =>
      (
        window as unknown as {
          neonforge: { queue: { list: () => Promise<{ entries: Array<{ id: string }> }> } }
        }
      ).neonforge.queue.list(),
    )
    .then((r) => r.entries.map((e) => e.id))
  expect(list).toContain('q2')
})

test('手动对话回合不推进队列（即使队列有 queued 条目）', async ({ page }) => {
  const h = await installMockBridge(page, {
    project: 'open',
    manualEmit: true,
    queueEntries: twoTasks('queued'),
  })
  await page.goto('/')
  await page.getByRole('button', { name: '打开已有项目' }).click()
  await page.waitForSelector('.nf-chat__input textarea', { timeout: 8000 })
  await sendChat(page, '一个与队列无关的问题')
  await h.emit([chunk.content('回答'), chunk.done()])
  await page.waitForTimeout(1200)
  expect(await h.queueStartCalls()).toEqual([])
})
