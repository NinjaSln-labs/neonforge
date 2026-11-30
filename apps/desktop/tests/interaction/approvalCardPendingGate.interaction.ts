// 2026-11-30 全量审计 P1-21 / P1-22：授权卡的 pending 门与拒绝定位
//
// P1-21：授权卡渲染条件只查 goalConfirmed，不查 pending。方案卡（pending=plan）待确认期间，
//        历史消息上残留的 write 授权卡仍可点 → tools.execute(approved:true) →
//        main 的授权门只在 !approved 时生效 → 写入在「新方案尚未确认」时执行了。
// P1-22：rejectToolCall 只 patch「最后一条 assistant 消息」的第 idx 个 toolCall。
//        拒绝的是历史消息上的旧卡时，最后一条里没有它 → 卡停在 need-approval，
//        对账 effect 立刻把 pending 置回 → 模型所有工具被 pendingBlocked 拦死（软死锁）。
//        批准路径早已按稳定 id 全局定位（patchToolCall），拒绝路径没有。
//
// 构造要点：授权卡只会在「目标+方案都已确认」后出现（renderer canExecute 与 main 硬序门），
// 所以「旧卡」必须来自方案确认之后的回退——模型重新提议方案（pending=plan）时旧卡仍在历史里。
import { test, expect } from '@playwright/test'
import { installMockBridge, chunk, toolCall } from './mockBridge'
import { startFromScratch, sendChat } from './scenarios'

test('P1-21：方案待确认期间，历史残留的授权卡不渲染（不能绕过 pending 门执行写入）', async ({
  page,
}) => {
  const h = await installMockBridge(page, {
    project: 'none',
    manualEmit: true,
    trustMode: 'strict',
  })
  await startFromScratch(page)
  await sendChat(page, '做个待办应用')
  await h.emit([chunk.tool('propose_goal', { statement: '做一个待办应用' }), chunk.done()])
  await expect(page.getByRole('button', { name: '确认目标' })).toBeVisible({ timeout: 10000 })
  await page.getByRole('button', { name: '确认目标' }).click()
  await h.emit([
    toolCall.proposePlan('单页方案', [{ path: '/test/keep.ts', reason: '入口' }]),
    chunk.done(),
  ])
  await expect(page.getByRole('button', { name: '确认执行' })).toBeVisible({ timeout: 10000 })
  await page.getByRole('button', { name: '确认执行' }).click()
  await page.waitForTimeout(400)

  // 方案已确认 → write /test/other.ts（清单外）→ strict 下弹授权卡
  await h.emit([toolCall.write('/test/keep.ts', 'x'), chunk.done()])
  const approveBtn = page.getByRole('button', { name: '允许执行', exact: true })
  await expect(approveBtn).toBeVisible({ timeout: 10000 })

  // 模型重新提议方案（pending=plan）——旧授权卡必须让位给方案卡
  await h.emit([
    toolCall.proposePlan('修订方案', [
      { path: '/test/keep.ts', reason: '入口' },
      { path: '/test/other.ts', reason: '追加' },
    ]),
    chunk.done(),
  ])
  await expect(page.getByRole('button', { name: '确认执行' })).toBeVisible({ timeout: 10000 })
  // 关键断言：方案卡在，授权卡不在（修复前它仍在，可点 → 绕过 pending 门写入）
  // 关键断言：方案卡在，授权卡不在（修复前它仍在，可点 → 绕过 pending 门写入）
  await expect(approveBtn).toHaveCount(0)
})

test('P1-22：拒绝历史消息上的旧授权卡 → 卡进入已拒绝终态（不软死锁）', async ({ page }) => {
  const h = await installMockBridge(page, {
    project: 'none',
    manualEmit: true,
    trustMode: 'strict',
  })
  await startFromScratch(page)
  await sendChat(page, '做个待办应用')
  await h.emit([chunk.tool('propose_goal', { statement: '做一个待办应用' }), chunk.done()])
  await expect(page.getByRole('button', { name: '确认目标' })).toBeVisible({ timeout: 10000 })
  await page.getByRole('button', { name: '确认目标' }).click()
  await h.emit([
    toolCall.proposePlan('单页方案', [{ path: '/test/keep.ts', reason: '入口' }]),
    chunk.done(),
  ])
  await expect(page.getByRole('button', { name: '确认执行' })).toBeVisible({ timeout: 10000 })
  await page.getByRole('button', { name: '确认执行' }).click()
  await page.waitForTimeout(400)

  // 第一张授权卡
  await h.emit([toolCall.write('/test/keep.ts', 'old'), chunk.done()])
  await expect(page.getByRole('button', { name: '允许执行', exact: true })).toBeVisible({
    timeout: 10000,
  })

  // 模型再输出一条纯文本消息（最后一条 assistant 变成这条）——旧卡落在历史消息上
  await h.emit([chunk.content('先说一句说明。'), chunk.done()])
  await page.waitForTimeout(500)

  // 拒绝那张旧卡
  await page.getByRole('button', { name: '拒绝', exact: true }).first().click()

  // 终态：卡显示已拒绝，不再显示「需要你批准」
  await expect(page.locator('.nf-toolcall__hint')).toHaveCount(0, { timeout: 10000 })
  await expect(page.locator('.nf-toolcall').filter({ hasText: '已拒绝授权' })).toHaveCount(1)
})
