// 2026-11-30：「新问题 / 设置 / 启动页」三个按钮曾共用 .nf-session__new 一个 class——
// 视觉无碍（各自父容器不同），但选择器与读屏分不清谁是谁。
// 本测试锁住语义分离：每个按钮都有唯一 class，且各自动作确实不同。
import { test, expect } from '@playwright/test'
import { installMockBridge, chunk } from './mockBridge'
import { startFromScratch, sendChat } from './scenarios'

test('三个头部按钮各有唯一语义 class（新问题 / 设置 / 启动页）', async ({ page }) => {
  await installMockBridge(page, { project: 'none', script: [[chunk.content('好')]] })
  await startFromScratch(page)
  await sendChat(page, '测试一下')
  await page.waitForTimeout(1000)

  // 各自唯一存在
  await expect(page.locator('button.nf-session__new-problem')).toHaveCount(1)
  await expect(page.locator('button.nf-chat__settings')).toHaveCount(1)
  await expect(page.locator('button.nf-chat__back-start')).toHaveCount(1)
  // 共享的样式 class 仍是三个（样式复用没被破坏）
  await expect(page.locator('button.nf-session__new')).toHaveCount(3)
})

test('「启动页」按钮回到启动页（语义 class 绑的是正确动作）', async ({ page }) => {
  await installMockBridge(page, { project: 'none', script: [[chunk.content('好')]] })
  await startFromScratch(page)
  await sendChat(page, '测试一下')
  await page.waitForTimeout(1000)

  await page.locator('button.nf-chat__back-start').click()
  // 启动页有场景卡片与输入框
  await expect(page.locator('.nf-start__input')).toBeVisible({ timeout: 10000 })
})

test('「新问题」按钮留在工作区并给出发起入口（不回启动页）', async ({ page }) => {
  await installMockBridge(page, { project: 'none', script: [[chunk.content('好')]] })
  await startFromScratch(page)
  await sendChat(page, '测试一下')
  await page.waitForTimeout(1000)

  await page.locator('button.nf-session__new-problem').click()
  await page.waitForTimeout(800)
  // 仍在工作区：对话输入框在，启动页输入框不在
  await expect(page.locator('.nf-chat__input textarea')).toBeVisible({ timeout: 10000 })
  await expect(page.locator('.nf-start__input')).toHaveCount(0)
})
