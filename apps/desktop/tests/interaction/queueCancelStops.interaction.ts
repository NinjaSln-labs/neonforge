// 2026-11-29 审计修复（P1-3-2）：队列取消运行中任务不触发停止——只翻状态，
// 聊天侧继续执行（孤儿任务，仍在计费）。
import { test, expect } from '@playwright/test'
import { installMockBridge, chunk } from './mockBridge'
import { startFromScratch, sendChat } from './scenarios'

const RUNNING_QUEUE = {
  entries: [
    {
      id: 'q1',
      title: '跑一个任务',
      status: 'running',
      position: 0,
      createdAt: '2026-11-29T00:00:00.000Z',
      updatedAt: '2026-11-29T00:00:00.000Z',
    },
  ],
}

test('取消运行中任务 → 聊天侧生成真正停止（不是只翻状态）', async ({ page }) => {
  const h = await installMockBridge(page, {
    project: 'none',
    manualEmit: true,
    extraInit: `
      window.__nfInterrupted = [];
      bridge.timeline = { log: async (e) => {
        if (e && e.type === 'conversation.interrupted') window.__nfInterrupted.push(e);
      } };
    `,
  })
  await page.addInitScript((q) => {
    const w = window as unknown as { neonforge: { queue: Record<string, unknown> } }
    w.neonforge.queue.list = async () => q
    w.neonforge.queue.cancel = async () => ({ ok: true, queue: { entries: [] } })
  }, RUNNING_QUEUE)

  await startFromScratch(page)
  // 制造「正在生成」状态：发一轮并让它停在流式中
  await sendChat(page, '开始干活')
  await h.emit([chunk.content('处理中'), chunk.done()])
  await expect(page.locator('.nf-statusbar')).toContainText('就绪', { timeout: 10000 })

  // 再发一轮并保持 streaming（不 emit done）
  await sendChat(page, '接着干')
  await page.waitForTimeout(400)

  // 去任务面板取消 running 任务
  await page.getByRole('button', { name: '任务', exact: true }).click()
  const queued = page.getByRole('button', { name: '取消' })
  await expect(queued).toBeVisible({ timeout: 10000 })
  await queued.click()

  // 关键断言：取消确实触发了「停止生成」——`stopGeneration` 会写 conversation.interrupted。
  // （只看状态栏不可靠：切 Tab 时 ConversationPanel 已卸载，「搭档处理中」本来就会消失。）
  await expect
    .poll(async () => ((await h.readCapture<unknown[]>('__nfInterrupted')) ?? []).length, {
      timeout: 10000,
    })
    .toBeGreaterThan(0)
  await expect(page.locator('.nf-statusbar')).not.toContainText('搭档处理中', { timeout: 10000 })
})
