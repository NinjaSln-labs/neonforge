// 2026-11-30 审计修复：队列任务必须收口。
// 原来从任务队列点「开始」跑的任务永远停在 running——UI 有「失败」标签却写不出来，
// 且 running 条目一直占着「进行中」的位子。
import { test, expect, type Page } from '@playwright/test'
import { installMockBridge, chunk } from './mockBridge'
import { startFromScratch } from './scenarios'

const QUEUED = {
  entries: [
    {
      id: 'q1',
      title: '队列里的任务',
      status: 'queued',
      position: 0,
      createdAt: '2026-11-30T00:00:00.000Z',
      updatedAt: '2026-11-30T00:00:00.000Z',
    },
  ],
}

const finishCalls = (page: Page) =>
  page.evaluate(
    () =>
      (window as unknown as { __nfQueueFinishCalls?: Array<{ outcome: string; entryId: string }> })
        .__nfQueueFinishCalls ?? [],
  )

async function startQueuedTask(page: Page): Promise<void> {
  await page.getByRole('button', { name: '任务', exact: true }).click()
  const start = page.getByRole('button', { name: '开始' }).first()
  await expect(start).toBeVisible({ timeout: 10000 })
  await start.click()
  // 回到对话区——本回合由 externalRequest 自动发送
  await expect(page.locator('.nf-chat__input textarea')).toBeVisible({ timeout: 10000 })
}

test('队列任务成功收口 → queue.finish(completed)', async ({ page }) => {
  const h = await installMockBridge(page, { project: 'none', manualEmit: true })
  // 种子：一条排队中的任务（UI「开始」按钮只在 queued/paused 可见）
  await page.addInitScript((q) => {
    const w = window as unknown as { neonforge: { queue: Record<string, unknown> } }
    w.neonforge.queue.list = async () => q
  }, QUEUED)
  await startFromScratch(page)
  await startQueuedTask(page)
  await h.emit([chunk.content('做完了'), chunk.done()])
  await expect.poll(async () => (await finishCalls(page)).at(-1)?.outcome).toBe('completed')
})

test('队列任务失败收口 → queue.finish(failed)（不卡在 running）', async ({ page }) => {
  const h = await installMockBridge(page, { project: 'none', manualEmit: true })
  await page.addInitScript((q) => {
    const w = window as unknown as { neonforge: { queue: Record<string, unknown> } }
    w.neonforge.queue.list = async () => q
  }, QUEUED)
  await startFromScratch(page)
  // 回合失败：让 gateway 返回 ok:false（页面加载后改，避免 init 脚本里 reference 时序）
  await page.evaluate(() => {
    const g = (window as unknown as { neonforge: { gateway: Record<string, unknown> } }).neonforge
      .gateway
    const orig = g.streamChat as (...a: unknown[]) => Promise<unknown>
    g.streamChat = async (...a: unknown[]) => {
      await orig.apply(g, a)
      return { ok: false, error: 'service-error', errorType: 'service' }
    }
  })
  await startQueuedTask(page)
  await h.emit([chunk.done()])
  await expect.poll(async () => (await finishCalls(page)).at(-1)?.outcome).toBe('failed')
})
