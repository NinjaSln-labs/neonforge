// S5 真机 2026-12-01 ⑤：edit 授权卡的 diff 预览可见。
//
// 现场：真机验收里 ⑤「edit diff 可见」未能以真实路径触发——标准信任模式下，方案清单内的文件
// 自动放行，不会出现 need-approval 卡。于是这一项在
// docs/audits/stage-gate-V1.5-S5-2026-12-01.md 里记为「未验证」。
//
// 本测试用 L3 把它变成可重复的断言：只要 edit 走到 need-approval（approval:'all' 强制），
// 卡上就必须显示 `将修改 <path>` 与 `- 旧行` / `+ 新行`（P2-7 修复的语义：
// 读 path/old/new，不是 filePath/oldText/newText）。
//
// 注：不在此测「清单内自动放行」——那是 renderer canExecute 与 main tools.decide 的真实逻辑，
// L3 mock 的 execute 不模拟它；用 mock 语义写反面对照会得到与产品相反的结论。
import { test, expect } from '@playwright/test'
import { installMockBridge, chunk, toolCall } from './mockBridge'
import { startFromScratch, sendChat } from './scenarios'

test('⑤：edit 授权卡显示 -/+ diff 预览（不是空卡）', async ({ page }) => {
  // approval:'all' —— 所有工具强制走 need-approval，确保 edit 一定弹卡
  const h = await installMockBridge(page, {
    project: 'none',
    manualEmit: true,
    approval: 'all',
  })
  await startFromScratch(page)
  await sendChat(page, '把 greeting 改一下')
  await h.emit([chunk.tool('propose_goal', { statement: '改 greeting' }), chunk.done()])
  await expect(page.getByRole('button', { name: '确认目标' })).toBeVisible({ timeout: 10000 })
  await page.getByRole('button', { name: '确认目标' }).click()

  await h.emit([
    toolCall.proposePlan('改文件', [{ path: '/test/b.ts', reason: '入口' }]),
    chunk.done(),
  ])
  await expect(page.getByRole('button', { name: '确认执行' })).toBeVisible({ timeout: 10000 })
  await page.getByRole('button', { name: '确认执行' }).click()
  await page.waitForTimeout(300)

  await h.emit([
    toolCall.edit('/test/b.ts', 'const greeting = "old"', 'const greeting = "new"'),
    chunk.done(),
  ])

  // 授权卡出现
  const approveBtn = page.getByRole('button', { name: '允许执行', exact: true })
  await expect(approveBtn).toBeVisible({ timeout: 10000 })

  // ⑤ 的关键断言：卡上有 diff 预览——路径 + 旧行 + 新行
  const preview = page.locator('.nf-toolcall__preview')
  await expect(preview).toBeVisible()
  await expect(preview).toContainText('将修改 /test/b.ts')
  await expect(preview).toContainText('- const greeting = "old"')
  await expect(preview).toContainText('+ const greeting = "new"')
})
