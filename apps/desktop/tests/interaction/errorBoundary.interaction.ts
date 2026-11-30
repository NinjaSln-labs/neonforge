// 2026-12-01 全量审计 P2：渲染层错误边界有兜底 UI（原先整页白屏）
import { test, expect } from '@playwright/test'
import { installMockBridge } from './mockBridge'

test('P2：渲染异常被错误边界接住——显示恢复入口而不是白屏', async ({ page }) => {
  await installMockBridge(page, { project: 'open' })
  // 让 App 在挂载后的第一次业务渲染里抛错：劫持 demo 注入的 delivery 为 getter，
  // 读取时抛错（真实世界中对应坏快照/结构不符导致的卡渲染 TypeError）
  await page.addInitScript(() => {
    Object.defineProperty(window, 'neonforge', {
      configurable: true,
      get() {
        throw new Error('synthetic render failure')
      },
    })
  })
  await page.goto('/')
  // 负对照：没有 ErrorBoundary 时 React 卸载整棵树——body 无文本、只有空 #root
  await expect(page.locator('.nf-errorboundary')).toBeVisible({ timeout: 10000 })
  await expect(page.locator('.nf-errorboundary__title')).toContainText('项目文件没有受影响')
  await expect(page.getByRole('button', { name: '重新加载界面' })).toBeVisible()
})
