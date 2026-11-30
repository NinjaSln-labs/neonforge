// 2026-11-30 全量审计 P1-9：重启恢复的 blocked 条目「恢复」是死按钮
//
// `resumeTask` 只把 status 翻成 running，不发送对话、不推进模型、不产生回合——
// 条目占住「每工作区单活跃」（I18）却什么都不做。用户只能再手动点「完成」或「取消」脱身。
//
// 修复后：恢复 = 重新开始这条任务——resume 成功后走与「开始」相同的启动路径
// （切回对话 + externalRequest 发送标题），由回合收口结算成 completed/failed。
import { test, expect, type Page } from '@playwright/test'
import { installMockBridge, chunk } from './mockBridge'
import { startFromScratch } from './scenarios'

const BLOCKED = {
  entries: [
    {
      id: 'b1',
      title: '被阻塞的任务',
      status: 'blocked',
      blockReason: '需要授权',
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

test('P1-9：点「恢复」真正开始回合（不是只翻状态）→ 回合结束后条目被收口', async ({ page }) => {
  const h = await installMockBridge(page, { project: 'none', manualEmit: true })
  await page.addInitScript((q) => {
    const w = window as unknown as { neonforge: { queue: Record<string, unknown> } }
    w.neonforge.queue.list = async () => q
  }, BLOCKED)
  await startFromScratch(page)

  await page.getByRole('button', { name: '任务', exact: true }).click()
  const resume = page.getByRole('button', { name: '恢复' }).first()
  await expect(resume).toBeVisible({ timeout: 10000 })
  await resume.click()

  // 关键断言：恢复后回到对话区并真的发出了一条消息（标题作为 externalRequest）
  await expect(page.locator('.nf-chat__input textarea')).toBeVisible({ timeout: 10000 })
  await expect(page.locator('.nf-msg').filter({ hasText: '被阻塞的任务' }).first()).toBeVisible({
    timeout: 10000,
  })

  // 回合正常结束 → 队列条目被收口（不是永久 running）
  await h.emit([chunk.content('恢复后跑完了'), chunk.done()])
  await expect.poll(async () => (await finishCalls(page)).at(-1)?.outcome).toBe('completed')
})
