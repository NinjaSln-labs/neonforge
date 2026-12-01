// S5 真机 2026-12-01 P1-B：目标未确认时，只读工具的授权请求必须有可见授权卡。
//
// 现场：新会话（goalConfirmed=false）里模型读项目根外文件 → main 侧 L3 逐次授权 →
// renderer 收到 needApproval → 但授权卡渲染条件要求 goalConfirmed → 卡不渲染。
// 状态栏提示「有操作待你批准（对话区授权卡）」，对话区却没有卡可点 → 模型停等授权，回合卡死（>3 min）。
//
// 修复：只读工具（isSideEffectAction=false）的 need-approval 卡不要求 goalConfirmed；
// 副作用工具（write/edit/bash/外网 GET）保持 goalConfirmed 守卫（P1-21 防绕过 pending 门）。
import { test, expect } from '@playwright/test'
import { installMockBridge, chunk, toolCall } from './mockBridge'
import { startFromScratch, sendChat } from './scenarios'

test('P1-B：目标未确认时，read 的授权卡可见且可点（不允许无声卡死）', async ({ page }) => {
  // approval:'all' —— read 也走 needApproval 路径（模拟 main 侧根外读取的 L3 逐次授权）
  const h = await installMockBridge(page, {
    project: 'none',
    manualEmit: true,
    approval: 'all',
  })
  await startFromScratch(page)
  // 不经过目标确认——直接让模型读根外文件（真机现场形态）
  await sendChat(page, '读一下 /tmp/outside.html 看看内容')
  await h.emit([toolCall.read('/tmp/outside.html'), chunk.done()])

  // 修复前：goalConfirmed=false → 卡不渲染，只有状态栏提示 → 本断言失败
  const approveBtn = page.getByRole('button', { name: '允许执行', exact: true })
  await expect(approveBtn).toBeVisible({ timeout: 10000 })

  // 卡可点：批准后请求继续执行（不要求先确认目标——只读不产生副作用）
  await approveBtn.click()
  await h.emit([chunk.content('读到了内容'), chunk.done()])
  await expect(page.locator('.nf-chat')).toBeVisible()
})

test('P1-B 反面对照：目标未确认时，副作用工具（write）的授权卡仍受 goalConfirmed 守卫', async ({
  page,
}) => {
  const h = await installMockBridge(page, {
    project: 'none',
    manualEmit: true,
    approval: 'write-edit',
  })
  await startFromScratch(page)
  await sendChat(page, '直接写个文件')
  // write 需授权，但目标未确认——授权卡不得渲染（P1-21 语义：副作用受目标确认守卫）
  await h.emit([toolCall.write('/test/a.ts', 'x'), chunk.done()])
  await page.waitForTimeout(800)
  await expect(page.getByRole('button', { name: '允许执行', exact: true })).toHaveCount(0)
})
