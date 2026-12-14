// 2026-12-14 真机缺陷修复（long-second-task-isolation 隔离探针 FAIL 根因）：
//
// 启动页首句（initialPrompt）自 2026-08-04 起是「进入工作区后自动发送一次」的语义，
// 但从未被清除：App 的 prefillPrompt 一直保留原值，ConversationPanel 的挂载 effect
// （deps=[]）每次**重挂载**都会再次读到它并自动发送。
//
// 「新问题」= MainWorkspace handleNew → chatKey+1 → ConversationPanel 重挂载 →
// 新会话首条用户消息变成**上一任务的原句**（真机 timeline 实证：第二回合会话开头
// problem.rerun 标题=hello.js 原文，0.4 秒后 world.js 消息才到——两个任务被搅在一个回合里，
// 模型在旧任务方案与新任务指令之间反复横跳，最终写到项目根外、证据门链永不收敛）。
//
// 语义裁定：initialPrompt 只属于「启动页首句」，必须一次性消费——
// 进入工作区后第一次挂载发送完即作废；任何后续重挂载（新问题/恢复）都不得重放。
//
// 断言用领域事件/桥调用（chatCount、sentMsgs），不用 UI 文案。
import { test, expect } from '@playwright/test'
import { installMockBridge, chunk } from './mockBridge'
import { sendChat, startFromScratch } from './scenarios'

test('启动页首句只消费一次：新问题重挂载不重放上一任务原句', async ({ page }) => {
  const h = await installMockBridge(page, {
    project: 'none',
    manualEmit: true,
    capture: { chatCount: true, sentMsgs: true },
  })
  await startFromScratch(page, '第一个任务：写 hello.js')
  await page.waitForSelector('.nf-chat__input textarea', { timeout: 8000 })

  // 启动页首句自动发送（恰好一次）
  await expect.poll(() => h.chatCount(), { timeout: 5000 }).toBe(1)
  await h.emit([chunk.content('好的，先给方案'), chunk.done()])
  await page.waitForTimeout(300)

  // 点「新问题」→ 新会话。初始提示词已在第一个面板挂载时消费——不得重放。
  await page.locator('button.nf-session__new-problem').click()
  await page.waitForTimeout(800) // 越过 initialPrompt 的 50ms 自动发送窗口
  expect(await h.chatCount()).toBe(1) // 负对照：修复前这里会是 2（上一任务原句被重放）
  expect(await page.locator('.nf-msg--user').count()).toBe(0) // 新会话以空对话开始

  // 新会话发新消息：首条用户消息必须是新文本（不得混入重放的旧句）
  await sendChat(page, '第二个任务：写 world.js')
  await expect.poll(() => h.chatCount(), { timeout: 5000 }).toBe(2)
  const sent = (await h.sentMessages()) ?? []
  const users = sent.filter((m) => m.role === 'user')
  expect(users[users.length - 1]?.content).toBe('第二个任务：写 world.js')
})
