// 2026-11-30 全量审计 P1-20：停止按钮打断队列任务 → 条目永久 running
//
// `stopGeneration` 里 sessionRef++ 让原回合失效，随后原回合的 finally 因
// `sessionRef.current === sid` 不成立而整体跳过 onTurnSettled——
// 队列条目永远停在 running：占住「每工作区单活跃」（I18）的唯一位置，
// 之后任意一个无关回合收口时还可能把它错标成 completed。
//
// 修复后：停止（按钮来源）主动替被中断的任务收口（failed），finally 因 sid 校验不会再动它。
import { test, expect, type Page } from '@playwright/test'
import { installMockBridge } from './mockBridge'
import { startFromScratch } from './scenarios'

const QUEUED = {
  entries: [
    {
      id: 'q-stop',
      title: '会被停止的任务',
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

test('P1-20：停止按钮打断队列任务 → 该条目被收口（不永久 running）', async ({ page }) => {
  await installMockBridge(page, { project: 'none', manualEmit: true })
  await page.addInitScript((q) => {
    const w = window as unknown as { neonforge: { queue: Record<string, unknown> } }
    w.neonforge.queue.list = async () => q
  }, QUEUED)
  await startFromScratch(page)

  // 从队列启动任务
  await page.getByRole('button', { name: '任务', exact: true }).click()
  await page.getByRole('button', { name: '开始' }).first().click()
  await expect(page.locator('.nf-chat__input textarea')).toBeVisible({ timeout: 10000 })
  // 回合在跑（模型未推完）
  await expect(
    page.locator('.nf-msg--assistant .nf-msg__body').filter({ hasText: '搭档处理中' }),
  ).toBeVisible({ timeout: 10000 })

  // 点停止
  await page.locator('.nf-chat__send--stop').click()

  // 关键断言：条目被收口（修复前它永远停在 running，finish 从不被调用）
  await expect.poll(async () => (await finishCalls(page)).at(-1)?.entryId).toBe('q-stop')
  await expect.poll(async () => (await finishCalls(page)).at(-1)?.outcome).toBe('failed')
})
