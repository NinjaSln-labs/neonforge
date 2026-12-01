// 2026-12-02 a11y：两处输入框的可访问名称。
//
// 背景：读屏软件不会把 `placeholder` 当名字——它只是提示。缺少 label / aria-label 的输入框
// 在辅助技术里会表现为「编辑框（未命名）」，用户不知道要填什么。
//
// 这两个框此前都只有 placeholder：
//   · MainWorkspace 的待办队列「添加任务」
//   · AssumptionCheckCard 每个假设的「补充或修正」
// 两处现已补 aria-label。本测试把名字钉死，防止后续改动把 placeholder 当唯一提示。
import { test, expect } from '@playwright/test'
import { installMockBridge, chunk, toolCall } from './mockBridge'
import { enterWorkspace, sendChat } from './scenarios'

test('a11y：待办队列与假设修正输入都有可访问名称', async ({ page }) => {
  const h = await installMockBridge(page, { project: 'open', manualEmit: true })
  await enterWorkspace(page)

  // 队列输入：待办面板在「任务」Tab 下才挂载（chatTab === 'tasks'）
  await page.getByRole('button', { name: '任务', exact: true }).click()
  const queueInput = page.getByRole('textbox', { name: '添加待办任务' })
  await expect(queueInput).toBeVisible({ timeout: 10000 })
  await page.getByRole('button', { name: '对话', exact: true }).click()

  // 假设修正输入：ask_user 的 assumptions → 假设核对卡（ADR-014）
  await sendChat(page, '做个网站')
  await h.emit([
    toolCall.askUser(
      '开始前先核对几个理解',
      'risk_confirmation',
      [],
      ['使用原生 HTML', '数据存 localStorage'],
    ),
    chunk.done(),
  ])
  await expect(page.locator('.nf-assumptioncheck')).toBeVisible({ timeout: 10000 })

  // 每条假设的修正框都有「假设 N 的补充或修正」这个名字
  await expect(page.getByRole('textbox', { name: '假设 1 的补充或修正' })).toBeVisible({
    timeout: 10000,
  })
})
