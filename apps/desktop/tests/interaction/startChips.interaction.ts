// 2026-12-17（ADR-031 / V1.5 Flow 1）：启动页「<5 字 / 未识别意图 → 二选一芯片」交互契约。
//
// 规格（docs/product/01-user-flows.md Flow 1 + 00-product-design.md §3.2）：
// - 输入少于 5 个字 + 回车 → 不直接猜测，输入框下方出现二选一芯片：
//   「新建一个项目」（→ Flow 4 新建）与「打开文件夹改这个」（→ 文件选择器 → Flow 3）；
// - ≥ 5 个字且可识别为「从零构建」→ 直接走 Flow 4（不出芯片）；
// - ≥ 5 个字但无法识别意图 → 仍出二选一芯片；
// - 「从零开始」「打开已有项目」两个常驻按钮不变（按钮路径不经芯片门）。
import { test, expect, type Page } from '@playwright/test'
import { installMockBridge } from './mockBridge'
import { gotoStart } from './scenarios'

const chips = (page: Page) => page.locator('.nf-start__chips')

test('少于 5 个字 + 回车 → 二选一芯片（不直接进工作区）；点「新建一个项目」→ 工作区并发送原句', async ({
  page,
}) => {
  await installMockBridge(page, { project: 'none' })
  await gotoStart(page)
  const input = page.locator('.nf-start__input')
  await input.fill('做个游戏')
  await input.press('Enter')

  await expect(chips(page)).toBeVisible({ timeout: 5000 })
  await expect(chips(page).getByRole('button', { name: /新建一个项目/ })).toBeVisible()
  await expect(chips(page).getByRole('button', { name: /打开文件夹改这个/ })).toBeVisible()
  // 不直接猜测：仍在启动页，未进入工作区
  await expect(page.locator('.nf-chat__input textarea')).toHaveCount(0)

  // 芯片「新建一个项目」→ Flow 4（工作区）+ 首句自动发送
  await chips(page)
    .getByRole('button', { name: /新建一个项目/ })
    .click()
  await expect(page.locator('.nf-chat__input textarea')).toBeVisible({ timeout: 10000 })
  await expect(page.locator('.nf-msg--user').first()).toContainText('做个游戏', { timeout: 10000 })
})

test('二选一芯片：点「打开文件夹改这个」→ 文件选择器 → 工作区（带入首句）', async ({ page }) => {
  await installMockBridge(page, { project: 'open' })
  await gotoStart(page)
  const input = page.locator('.nf-start__input')
  await input.fill('改一下')
  await input.press('Enter')
  await expect(chips(page)).toBeVisible({ timeout: 5000 })

  await chips(page)
    .getByRole('button', { name: /打开文件夹改这个/ })
    .click()
  await expect(page.locator('.nf-chat__input textarea')).toBeVisible({ timeout: 10000 })
  await expect(page.locator('.nf-msg--user').first()).toContainText('改一下', { timeout: 10000 })
})

test('≥ 5 字可识别从零构建意图 + 回车 → 直接进工作区（无需芯片）', async ({ page }) => {
  await installMockBridge(page, { project: 'none' })
  await gotoStart(page)
  const input = page.locator('.nf-start__input')
  await input.fill('帮我做个记账工具')
  await input.press('Enter')

  await expect(page.locator('.nf-chat__input textarea')).toBeVisible({ timeout: 10000 })
  await expect(page.locator('.nf-msg--user').first()).toContainText('帮我做个记账工具', {
    timeout: 10000,
  })
})

test('≥ 5 字但无法识别意图 + 回车 → 仍出芯片；编辑输入后收起、再回车再出', async ({ page }) => {
  await installMockBridge(page, { project: 'none' })
  await gotoStart(page)
  const input = page.locator('.nf-start__input')
  await input.fill('今天天气怎么样')
  await input.press('Enter')

  await expect(chips(page)).toBeVisible({ timeout: 5000 })
  await expect(page.locator('.nf-chat__input textarea')).toHaveCount(0)

  // 编辑输入 → 芯片收起
  await input.fill('今天天气怎么样啊')
  await expect(chips(page)).toHaveCount(0)
  // 再回车（仍无法识别）→ 芯片再出现
  await input.press('Enter')
  await expect(chips(page)).toBeVisible({ timeout: 5000 })
})
