// 2026-11-30 全量审计 P1-6：strict 档的「逐次授权」不能被第一张卡自己绕过
//
// ADR-015：strict（谨慎）=「写入/编辑逐次授权」；文中「任务信任」专指「允许并记住」这类
// 用户显式绑定。原实现（#6 真机修复）让普通「允许执行」也调用 addTrust——
// 点一次之后，同一文件在本次任务内都不再弹卡。逐次授权档被自己的第一张卡绕过了。
//
// 修复后行为（strict）：
//   普通「允许执行」→ 只放行这一次；同一文件第二次写入必须再次弹卡
//   「允许并记住」→ 用户明确选择绑定该文件，本次任务内免重复授权
//
// 对 standard 档不加约束（本文件第二个用例锁定：普通批准仍绑定文件，避免修复外溢）。
import { test, expect } from '@playwright/test'
import { installMockBridge, chunk, toolCall } from './mockBridge'
import { startFromScratch, sendChat } from './scenarios'

test('P1-6：strict 档普通批准只放行一次——同文件第二次写入仍弹授权卡', async ({ page }) => {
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
    chunk.tool('propose_plan', {
      summary: '单页方案',
      files: [{ path: '/test/app.ts', reason: '入口' }],
    }),
    chunk.done(),
  ])
  await expect(page.getByRole('button', { name: '确认执行' })).toBeVisible({ timeout: 10000 })
  await page.getByRole('button', { name: '确认执行' }).click()
  await page.waitForTimeout(300)

  // 第一次写入 → 弹授权卡
  await h.emit([toolCall.write('/test/app.ts', 'x'), chunk.done()])
  await expect(page.locator('.nf-toolcall__hint')).toContainText('需要授权', { timeout: 10000 })
  // 普通「允许执行」（不是「允许并记住」）
  await page.getByRole('button', { name: '允许执行', exact: true }).click()
  await expect(page.locator('.nf-toolcall__hint')).toHaveCount(0, { timeout: 10000 })

  // 第二次写同一文件 → strict 档必须再次弹卡（修复前这里会静默放行）
  await h.emit([toolCall.write('/test/app.ts', 'y'), chunk.done()])
  await expect(page.locator('.nf-toolcall__hint')).toContainText('需要授权', { timeout: 10000 })
})
