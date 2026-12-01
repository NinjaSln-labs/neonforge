// S5 真机 2026-12-01 P1-D：打字确认必须与点卡等价——不得被判隐式拒绝，也不得伪造问题。
//
// 真机证据（Mac 新包 + 真实模型，timeline seq）：
//   · seq 29/31：请求用户给目标卡打字的「确认，目标清楚了」（正是按钮自己的固定文案）
//     → task.goal_rejected + decision.resolved(action=reject, reason.direction.text=用户原话)
//   · seq 92/94：方案卡同样——「确认，按方案执行」→ task.plan_rejected
//   · seq 32/95/201：每次都还新建一条 title=「确认…」/「已解决」的问题实例（假台账）
//
// 本测试走真实打字路径（sendChat）而非点按钮，锁定三件事：
//   ① 打字确认 → 领域确认事件（task.goal_confirmed / task.plan_confirmed），不是 rejected
//   ② 打字确认不新建问题（台账只认真实输入）
//   ③ 卡片确实消失、模型被放行进入下一阶段
import { test, expect } from '@playwright/test'
import { installMockBridge, chunk } from './mockBridge'
import { sendChat, startFromScratch } from './scenarios'

interface Ev {
  type: string
  detail?: { title?: string; point?: string; action?: string }
}

test('P1-D 打字「确认，目标清楚了」/「确认，按方案执行」= 确认（不拒绝、不造问题）', async ({
  page,
}) => {
  const h = await installMockBridge(page, {
    project: 'none',
    manualEmit: true,
    capture: { sentMsgs: true },
    extraInit: `
      window.__nfEvents = [];
      bridge.timeline = { log: async (e) => {
        if (e && (e.type === 'problem.created' || e.type === 'problem.rerun' ||
                  e.type === 'task.goal_confirmed' || e.type === 'task.plan_confirmed' ||
                  e.type === 'task.goal_rejected' || e.type === 'task.plan_rejected')) {
          window.__nfEvents.push({ type: e.type, detail: e.detail });
        }
      } };
    `,
  })
  await startFromScratch(page)

  // 用户真实输入 → 1 条 problem.created
  await sendChat(page, '写个 hello.txt')
  await h.emit([chunk.tool('propose_goal', { statement: '写个 hello.txt' }), chunk.done()])
  await expect(page.getByRole('button', { name: '确认目标' })).toBeVisible({ timeout: 10000 })

  // 打字确认（不点按钮）——与按钮固定文案完全一致
  await sendChat(page, '确认，目标清楚了')
  await page.waitForTimeout(1200)

  // ① 领域事件：确认而非拒绝
  let evs = (await h.readCapture<Ev[]>('__nfEvents')) ?? []
  expect(evs.some((e) => e.type === 'task.goal_confirmed')).toBe(true)
  expect(evs.some((e) => e.type === 'task.goal_rejected')).toBe(false)
  // ② 台账：只有用户首条真实输入，没有「确认…」假问题
  const problems = evs.filter((e) => e.type === 'problem.created' || e.type === 'problem.rerun')
  expect(problems.map((p) => p.detail?.title)).toEqual(['写个 hello.txt'])
  // ③ 目标卡消失
  await expect(page.getByRole('button', { name: '确认目标' })).toHaveCount(0)

  // 方案卡 → 同样打字确认
  await h.emit([
    chunk.tool('propose_plan', {
      summary: '单文件方案',
      files: [{ path: '/test/hello.txt', reason: '新建' }],
    }),
    chunk.done(),
  ])
  await expect(page.getByRole('button', { name: '确认执行' })).toBeVisible({ timeout: 10000 })

  await sendChat(page, '确认，按方案执行')
  await page.waitForTimeout(1200)

  evs = (await h.readCapture<Ev[]>('__nfEvents')) ?? []
  expect(evs.some((e) => e.type === 'task.plan_confirmed')).toBe(true)
  expect(evs.some((e) => e.type === 'task.plan_rejected')).toBe(false)
  const problems2 = evs.filter((e) => e.type === 'problem.created' || e.type === 'problem.rerun')
  expect(problems2.map((p) => p.detail?.title)).toEqual(['写个 hello.txt'])
  await expect(page.getByRole('button', { name: '确认执行' })).toHaveCount(0)
})
