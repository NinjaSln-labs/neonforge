// 2026-11-30 全量审计 P1-2：确认卡按钮不得伪造用户问题
//
// 原实现：卡按钮直接 `sendRef.current({ text: '确认，目标清楚了' })`，与用户打字同路 →
// `onUserMessage` 无条件触发 → `MainWorkspace.handleUserMessage` 里 `createProblem(text)`。
// 后果：① 每点一次确认/拒绝，问题台账多一条假问题；② `lastPromptRef` 被覆盖，
// 交付包「再跑一遍」发送「确认，目标清楚了」而不是原始需求。
//
// 断言用领域事件（problem.created 的 title），不用 UI 文本——UI 文案会变，事件语义不会。
import { test, expect } from '@playwright/test'
import { installMockBridge, chunk } from './mockBridge'
import { sendChat, startFromScratch } from './scenarios'

test('P1-2：点确认卡不创建新问题（台账只记录用户真实输入）', async ({ page }) => {
  const h = await installMockBridge(page, {
    project: 'none',
    manualEmit: true,
    capture: { sentMsgs: true },
    extraInit: `
      window.__nfProblems = [];
      bridge.timeline = { log: async (e) => {
        if (e && (e.type === 'problem.created' || e.type === 'problem.rerun')) {
          window.__nfProblems.push({ type: e.type, title: e.detail && e.detail.title });
        }
      } };
    `,
  })
  await startFromScratch(page)

  // 用户真实输入 → 1 条 problem.created
  await sendChat(page, '做一个待办应用')
  await h.emit([chunk.tool('propose_goal', { statement: '做一个待办应用' }), chunk.done()])
  await expect(page.getByRole('button', { name: '确认目标' })).toBeVisible({ timeout: 10000 })

  // 点「确认目标」——这一步在修复前会再造一条 title='确认，目标清楚了' 的问题
  await page.getByRole('button', { name: '确认目标' }).click()
  // 等卡片交互引发的后续流结束（mock 会继续回 next 轮或空）
  await page.waitForTimeout(800)

  const problems =
    (await h.readCapture<Array<{ type: string; title?: string }>>('__nfProblems')) ?? []
  // 断言：只有用户原文那一条，没有卡文案造的假问题
  expect(problems.length).toBe(1)
  expect(problems[0]?.type).toBe('problem.created')
  expect(problems[0]?.title).toBe('做一个待办应用')

  // 再走一遍方案卡，确认第二张卡也不造问题
  await h.emit([
    chunk.tool('propose_plan', {
      summary: '单页方案',
      files: [{ path: '/test/app.ts', reason: '入口' }],
    }),
    chunk.done(),
  ])
  await expect(page.getByRole('button', { name: '确认执行' })).toBeVisible({ timeout: 10000 })
  await page.getByRole('button', { name: '确认执行' }).click()
  await page.waitForTimeout(800)

  const after = (await h.readCapture<Array<{ type: string; title?: string }>>('__nfProblems')) ?? []
  expect(after.length).toBe(1)
  expect(after[0]?.title).toBe('做一个待办应用')
})
