// ADR-027（Flow 8 应用生命周期）L3：
// - 崩溃后启动 + 上次项目目录可用 → 自动进工作区（不经过启动页）+ 顶部恢复条（可关闭）；
// - 非崩溃启动 → 启动页，无恢复条（正常关闭不自动恢复）；
// - 上次项目目录已删 → 回落启动页（status 里 lastRoot=null）；
// - 退出确认：主进程推送 lifecycle:quit-requested → 应用内确认层 [关闭][取消] → quitConfirm 入参；
// - 项目切换上报：进工作区上报路径、回启动页上报 null（退出恢复的数据源）。
// 实现：mockBridge 不内置 lifecycle——用 extraInit 逃生舱同作用域补通道（失败/成功两态由闭包变量控制）。
import { test, expect, type Page } from '@playwright/test'
import { installMockBridge } from './mockBridge'
import { enterWorkspace, gotoStart } from './scenarios'

/** lifecycle 通道注入源：status 返回值与 quitConfirm 捕获都由 window.__nfLifecycle 控制。 */
const lifecycleExtra = (status: { crashed: boolean; lastRoot: string | null }) => `
  bridge.lifecycle = {
    status: async () => window.__nfLifecycle.status,
    setLastRoot: async (root) => { window.__nfLifecycle.lastRootCalls.push(root); return { ok: true } },
    quitConfirm: async (quit) => { window.__nfLifecycle.quitCalls.push(quit); return { ok: true } },
    onQuitRequested: (cb) => { window.__nfLifecycle.quitCb = cb; return () => { window.__nfLifecycle.quitCb = null } },
  }
  window.__nfLifecycle = {
    status: ${JSON.stringify(status)},
    lastRootCalls: [],
    quitCalls: [],
    quitCb: null,
    requestQuit(n) { if (window.__nfLifecycle.quitCb) window.__nfLifecycle.quitCb(n) },
  }
`

const read = <T>(page: Page, expr: string) => page.evaluate(expr) as Promise<T>

/** 与 gotoStart 相同的导航（含一次重载重试），但**不断言启动页**——
 *  崩溃恢复的语义就是不经过启动页，gotoStart 的「启动页必须出现」前置条件与此相斥。 */
async function openApp(page: Page): Promise<void> {
  let navErr: unknown
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      await page.goto('http://localhost:5175/')
      navErr = undefined
      break
    } catch (e) {
      navErr = e
      if (attempt === 1) await page.waitForTimeout(300)
    }
  }
  if (navErr) throw new Error('导航失败（重试后仍失败）', { cause: navErr })
}

test('崩溃后启动 + 目录可用 → 自动进工作区 + 恢复条；恢复条可关闭', async ({ page }) => {
  await installMockBridge(page, {
    project: 'open',
    extraInit: lifecycleExtra({ crashed: true, lastRoot: '/test' }),
  })
  // 不点「打开已有项目」——直接加载应用：引导链应自行进入工作区
  await openApp(page)
  await expect(page.locator('.nf-chat__input textarea')).toBeVisible({ timeout: 10000 })
  const recovery = page.locator('.nf-recovery')
  await expect(recovery).toBeVisible()
  await expect(recovery).toContainText('已恢复到上次意外关闭之前的位置')
  await page.locator('.nf-recovery__dismiss').click()
  await expect(recovery).toHaveCount(0)
})

test('非崩溃启动 → 启动页，无恢复条；status 失败（旧 bridge）同样回落启动页', async ({ page }) => {
  await installMockBridge(page, {
    project: 'open',
    extraInit: lifecycleExtra({ crashed: false, lastRoot: '/test' }),
  })
  await gotoStart(page)
  await expect(page.locator('.nf-start')).toBeVisible()
  await expect(page.locator('.nf-recovery')).toHaveCount(0)

  // 旧 bridge（无 lifecycle 通道）——不得崩、回落启动页
  await page.addInitScript(() => {})
  const page2 = await page.context().newPage()
  await installMockBridge(page2, { project: 'open' })
  await gotoStart(page2)
  await expect(page2.locator('.nf-start')).toBeVisible()
  await page2.close()
})

test('崩溃但上次目录已删（lastRoot=null）→ 回落启动页，不造假跳转', async ({ page }) => {
  await installMockBridge(page, {
    project: 'open',
    extraInit: lifecycleExtra({ crashed: true, lastRoot: null }),
  })
  await gotoStart(page)
  await expect(page.locator('.nf-start')).toBeVisible()
  await expect(page.locator('.nf-recovery')).toHaveCount(0)
})

test('退出确认层：推送 pending=3 → 文案与两个按钮；取消/关闭各上报一次 quitConfirm', async ({
  page,
}) => {
  await installMockBridge(page, {
    project: 'open',
    extraInit: lifecycleExtra({ crashed: false, lastRoot: null }),
  })
  await enterWorkspace(page)
  // 主进程拦截关窗/退出 → 推送（这里模拟推送，不真正关窗口）
  await page.evaluate(() => {
    ;(
      window as unknown as { __nfLifecycle: { requestQuit(n: number): void } }
    ).__nfLifecycle.requestQuit(3)
  })
  const dialog = page.locator('.nf-quitconfirm')
  await expect(dialog).toBeVisible()
  await expect(dialog).toContainText('有 3 处改动待你确认')
  await expect(dialog.getByRole('button', { name: '取消' })).toBeVisible()
  await expect(dialog.getByRole('button', { name: '关闭' })).toBeVisible()

  // 取消 → 确认层消失 + quitConfirm(false)；再次推送仍可弹（用户可改主意）
  await dialog.getByRole('button', { name: '取消' }).click()
  await expect(dialog).toHaveCount(0)
  await expect.poll(() => read<number[]>(page, 'window.__nfLifecycle.quitCalls')).toEqual([false])

  await page.evaluate(() => {
    ;(
      window as unknown as { __nfLifecycle: { requestQuit(n: number): void } }
    ).__nfLifecycle.requestQuit(1)
  })
  await expect(page.locator('.nf-quitconfirm')).toBeVisible()
  await page.locator('.nf-quitconfirm__quit').click()
  await expect
    .poll(() => read<number[]>(page, 'window.__nfLifecycle.quitCalls'))
    .toEqual([false, true])
})

test('项目切换上报：进工作区 → 根路径；回启动页 → null（退出恢复的数据源）', async ({ page }) => {
  await installMockBridge(page, {
    project: 'open',
    extraInit: lifecycleExtra({ crashed: false, lastRoot: null }),
  })
  await gotoStart(page)
  // 启动页（未打开项目）上报 null（清除上次项目——用户主动回到启动页）
  await expect
    .poll(() => read<unknown[]>(page, 'window.__nfLifecycle.lastRootCalls'))
    .toEqual([null])
  await page.getByRole('button', { name: '打开已有项目' }).click()
  await expect(page.locator('.nf-chat__input textarea')).toBeVisible({ timeout: 8000 })
  await expect
    .poll(() => read<unknown[]>(page, 'window.__nfLifecycle.lastRootCalls'))
    .toEqual([null, '/test'])
  await page.locator('.nf-chat__back-start').click()
  await expect(page.locator('.nf-start')).toBeVisible()
  await expect
    .poll(() => read<unknown[]>(page, 'window.__nfLifecycle.lastRootCalls'))
    .toEqual([null, '/test', null])
})
