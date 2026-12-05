// 2026-12-03（601s 停摆收口）：工具链自动续跑走到尽头、模型只回话不调工具时，
// `maybeContinue` 原实现直接 releaseWorking，会话静默死。
//
// 真机现场（timeline-a0610784，long-second-task-isolation）：
//   task.goal_confirmed → check-capability 工具 → 模型回纯文本
//   「Node 运行时可用（v24.18.0），零依赖脚本不需要装任何东西。」→ 601 s 静默。
//   **现场从无 task.plan_confirmed**——模型没提交方案就停了，useChatStream 的 done 分支
//   在 !planConfirmed 时不跑 detectStuck → 停滞计数器恒 0。
//
// 两条修复契约（互为镜像，缺一不可）：
// 1. 方案已确认（工具链中段停住）→ 读既有计数器（≥1，只读不重跑 detectStuck）→ 补一句「继续调工具」。
// 2. 方案未确认（调研后没提交方案就停）→ 一次性 propose_plan 引导；仍停 → 转人工提示（有界）。
//
// 测试群（三条）：
// C1 正面（契约 1）+ C2 负对照（用户回合 depth=0 不补催——同时守卫 S7-3b 的升级轨道）
// + C3 正面（契约 2——真机 601s 形态）。
import { expect, test } from '@playwright/test'
import { installMockBridge, chunk, toolCall } from './mockBridge'
import { compose, mergedPlanProposeLines, startFromScratch } from './scenarios'

type TlogEvent = { type: string; detail?: Record<string, unknown> }
const stallNudges = (events: TlogEvent[] | undefined): number =>
  (events ?? []).filter(
    (e) => e.type === 'conversation.system_nudge' && e.detail?.source === 'maybeContinue-stall',
  ).length

test('C1：工具回填后模型只回话 → 补催一次（链不再静默死）', async ({ page }) => {
  // 剧本：目标 → 方案 → ① check-capability（工具，只读自动放行）→ ② 纯文本回话
  // 没有 ③：修复前这条链在 ② 之后直接死掉——断言等不到补催即红。
  const script = compose(mergedPlanProposeLines('做个零依赖脚本', ['hello.js']), [
    [toolCall.checkCapability('/test'), chunk.done()],
    [chunk.content('Node 运行时可用（v24.18.0），零依赖脚本不需要装任何东西。'), chunk.done()],
  ])
  const h = await installMockBridge(page, {
    project: 'none',
    extraInit: `
      window.__stallTlog = []
      bridge.timeline = { log: async (e) => { if (e) window.__stallTlog.push(e) } }
    `,
    script,
  })
  await startFromScratch(page, '写个 hello 脚本')
  await expect(page.getByRole('button', { name: '确认执行' })).toBeVisible({ timeout: 10000 })
  await page.getByRole('button', { name: '确认执行' }).click()

  // 工具执行（check-capability 只读——自动放行，无授权卡）
  await expect(page.locator('.nf-toolcall--done').first()).toBeVisible({ timeout: 15000 })

  // 关键断言：补催以系统消息捕获（detail.source='maybeContinue-stall'）
  await expect
    .poll(async () => stallNudges(await h.readCapture<TlogEvent[]>('__stallTlog')), {
      timeout: 20000,
      intervals: [200],
    })
    .toBe(1)

  // 补催不得进用户通道（气泡/输入框）
  await expect(page.locator('.nf-chat__list')).not.toContainText('你刚回复了文字但没有调用任何工具')
})

test('C2（负对照）：用户回合只回话 → 不补催（用户在场，语义不变）', async ({ page }) => {
  // 剧本：目标 → 方案 → 直接纯文本回话（**没有工具链**——用户回合 depth=0）
  const script = compose(mergedPlanProposeLines('做个零依赖脚本', ['hello.js']), [
    [chunk.content('这个任务很简单，我建议你先确认一下运行环境。'), chunk.done()],
  ])
  const h = await installMockBridge(page, {
    project: 'none',
    extraInit: `
      window.__stallTlog2 = []
      bridge.timeline = { log: async (e) => { if (e) window.__stallTlog2.push(e) } }
    `,
    script,
  })
  await startFromScratch(page, '写个 hello 脚本')
  await expect(page.getByRole('button', { name: '确认执行' })).toBeVisible({ timeout: 10000 })
  await page.getByRole('button', { name: '确认执行' }).click()

  // 等模型那句回话落地
  await expect(page.locator('.nf-chat__list')).toContainText('我建议你先确认一下运行环境', {
    timeout: 15000,
  })
  // 再等一小段——若补催错误地覆盖了用户回合，这里会抓到
  await page.waitForTimeout(2500)
  expect(stallNudges(await h.readCapture<TlogEvent[]>('__stallTlog2'))).toBe(0)
})

test('C3：真机 601s 形态（方案未确认、调研工具后只回话）→ propose_plan 补催一次', async ({
  page,
}) => {
  // 复刻真机 timeline-a0610784-f6df-4b73-b38f-92e10a2e7081 的死亡链：
  //   task.goal_confirmed → check-capability（工具）→ 模型回纯文本「Node 运行时可用…」→ 601s 静默。
  // 现场**从未有 task.plan_confirmed**（模型没提交方案就停了）——useChatStream 的 done 分支在
  // !planConfirmed 时不跑 detectStuck，计数器恒 0，所以这不是 a) 分支能覆盖的形态。
  // P3b（ADR-024）：合并卡统一为 pending —— 该形态只能在「方案卡被用户拒绝」（pending 清）
  // 后出现：拒绝 → 模型回话不重提议 → depth>0 补催 propose_plan 一次。
  const script = compose([
    [
      toolCall.proposePlan('先探环境', [{ path: 'hello.js', reason: '脚本' }], {
        goal: '做个零依赖脚本',
      }),
      chunk.done(),
    ],
    [toolCall.checkCapability('/test'), chunk.done()],
    [chunk.content('Node 运行时可用（v24.18.0），零依赖脚本不需要装任何东西。'), chunk.done()],
  ])
  const h = await installMockBridge(page, {
    project: 'none',
    capture: { chatCount: true },
    extraInit: `
      window.__stallTlog3 = []
      bridge.timeline = { log: async (e) => { if (e) window.__stallTlog3.push(e) } }
    `,
    script,
  })
  await startFromScratch(page, '写个 hello 脚本')
  // 合并方案卡 → 用户「修改方案」（拒绝）→ pending 清、planWasRejected 置位 → 自动 send 续轮
  await expect(page.getByRole('button', { name: '确认执行' })).toBeVisible({ timeout: 15000 })
  await page.getByRole('button', { name: '修改方案' }).click()
  // 被拒后模型续轮只跑工具/回话、不再提方案（pending=none + !planConfirmed）→ chainEndGuard 补催
  await expect
    .poll(
      async () =>
        await page.evaluate(() => (window as unknown as { __nfChatCount: number }).__nfChatCount),
      { timeout: 20000 },
    )
    .toBeGreaterThanOrEqual(2)

  // 补催（P3b 形态：方案被拒后的 propose_plan 重提引导——source=plan-reject 族）
  const planNudges = async () =>
    ((await h.readCapture<TlogEvent[]>('__stallTlog3')) ?? []).filter(
      (e) =>
        e.type === 'conversation.system_nudge' &&
        typeof e.detail?.content === 'string' &&
        e.detail.content.includes('立即调用 propose_plan'),
    ).length
  await expect.poll(planNudges, { timeout: 20000, intervals: [200] }).toBeGreaterThanOrEqual(1)

  // 补催不得进用户通道
  await expect(page.locator('.nf-chat__list')).not.toContainText('你还没有提交执行方案就停下了')
})
