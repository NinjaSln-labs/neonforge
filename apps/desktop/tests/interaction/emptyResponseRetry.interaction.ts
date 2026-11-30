// 2026-11-30 长程任务暴露的真缺陷：模型返回空内容（无 content、无 toolCalls）时对话静默卡死。
//
// 原实现三处断裂：
//   ① useChatStream 把空响应的 status 设成 'done' → 重试按钮渲染条件 status==='error' 不成立；
//   ② retryFailedTurn 守卫 last.status!=='error' → 即使点了也直接 return；
//   ③ maybeContinue 遇到 calls.length===0 只 releaseWorking 静默停住 → 引擎自己不补救。
//
// 契约：空响应必须自动重试一次（引擎兜底），且用户手动重试入口也得可用。
import { test, expect } from '@playwright/test'
import { installMockBridge, chunk } from './mockBridge'
import { startFromScratch, sendChat } from './scenarios'

test('模型返回空内容 → 引擎自动重试一次并恢复（不静默卡死）', async ({ page }) => {
  const h = await installMockBridge(page, {
    project: 'none',
    capture: { chatCount: true },
    // 第 1 轮空响应，第 2 轮正常内容——由 mock 自行推流，不依赖 manualEmit 的全局回调
    script: [
      [chunk.done()], // 只发 done，没有 content / toolCalls
      [chunk.content('回来了'), chunk.done()],
    ],
  })
  await startFromScratch(page)
  await sendChat(page, '帮我看一下这个项目')

  // 引擎应自动再请求一次（chatCount 1 → 2），并展示第二轮内容
  await expect(page.locator('.nf-chat__list')).toContainText('回来了', { timeout: 15000 })
  expect(await h.chatCount()).toBeGreaterThanOrEqual(2)
})

test('空响应且自动重试也失败 → 用户仍有可点的重试入口', async ({ page }) => {
  await installMockBridge(page, {
    project: 'none',
    capture: { chatCount: true },
    // 两次都是空响应——自动重试用完，交给用户
    script: [[chunk.done()], [chunk.done()], [chunk.content('手动的回来了'), chunk.done()]],
  })
  await startFromScratch(page)
  await sendChat(page, '帮我看一下这个项目')

  await expect(page.locator('.nf-chat__list')).toContainText('搭档没有返回内容', {
    timeout: 15000,
  })
  const retry = page.locator('.nf-msg__retry').last()
  await expect(retry).toBeVisible({ timeout: 10000 })
  await retry.click()
  await expect(page.locator('.nf-chat__list')).toContainText('手动的回来了', { timeout: 15000 })
})
