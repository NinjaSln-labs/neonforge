// ADR-028（Flow 4 S11/S12）L3：交付包完成态「一键安装并预览」+ 失败三分支。
// 数据源：mockBridge installEnv（node_modules/包管理器）+ executeResults 控制 bash/start-server 返回。
// 预览打开走 window.open → main.ts setWindowOpenHandler 转发系统浏览器（L3 断言 window.open 入参）。
import { test, expect, type Page } from '@playwright/test'
import { installMockBridge } from './mockBridge'
import { enterWorkspace } from './scenarios'

const deliveredPkg = {
  status: 'delivered' as const,
  summary: '已写入 1 个文件',
  artifacts: ['/test/index.html'],
  acceptance: [],
  nextSteps: [],
  rerunLabel: '↻ 再跑一遍',
  rerunPrompt: '做一个页面',
}

async function openOutput(page: Page) {
  await enterWorkspace(page)
  await page.getByRole('button', { name: '产物' }).click()
  await page.waitForTimeout(250)
}

/** 捕获 tools.execute 入参 + window.open 入参 */
const captureInit = `
  window.__nfExecCalls = [];
  window.__nfOpened = [];
  const origExecute = bridge.tools.execute;
  bridge.tools.execute = async (name, args, opts) => {
    window.__nfExecCalls.push({ name, args, opts });
    return origExecute(name, args, opts);
  };
  window.open = (url) => { window.__nfOpened.push(String(url)); return null };
`

test('delivered 包 → 「一键安装并预览」出现；安装（无 node_modules）→ 启动 → 已运行', async ({
  page,
}) => {
  await installMockBridge(page, {
    project: 'open',
    demo: { delivery: deliveredPkg },
    installEnv: { hasNodeModules: false, packageManager: 'npm' },
    executeResults: {
      bash: { ok: true, data: 'added 42 packages' },
      'start-server': { ok: true, data: { url: 'http://localhost:5199', port: 5199 } },
    },
    extraInit: captureInit,
  })
  await openOutput(page)
  const btn = page.getByRole('button', { name: '一键安装并预览' })
  await expect(btn).toBeVisible()
  await btn.click()
  // 断言确定性终态（2026-11-30 教训：install/start 的瞬态文案窗口与轮询同量级，不可断言瞬态）
  await expect(page.locator('.nf-preview__text--ok')).toContainText('http://localhost:5199', {
    timeout: 10000,
  })
  // 安装命令与包管理器一致
  const calls = await page.evaluate(
    () => (window as unknown as { __nfExecCalls: unknown[] }).__nfExecCalls,
  )
  expect(calls[0]).toMatchObject({ name: 'bash', args: { command: 'npm install' } })
  // ADR-033：安装（approved=true）前必须向 main 申请 args 指纹票据（同一 bash 参数）
  const ticketCalls = await page.evaluate(
    () =>
      (
        window as unknown as {
          __nfTicketCalls?: Array<{ name: string; args: { command?: string } }>
        }
      ).__nfTicketCalls ?? [],
  )
  expect(ticketCalls[0]).toMatchObject({ name: 'bash', args: { command: 'npm install' } })
  // 打开预览 → window.open 入参 =
  await page.getByRole('button', { name: '在浏览器中打开' }).click()
  await expect
    .poll(() => page.evaluate(() => (window as unknown as { __nfOpened: string[] }).__nfOpened))
    .toEqual(['http://localhost:5199'])
})

test('node_modules 已存在 → 跳过安装直接启动（如实显示依赖已就绪）', async ({ page }) => {
  await installMockBridge(page, {
    project: 'open',
    demo: { delivery: deliveredPkg },
    installEnv: { hasNodeModules: true, packageManager: 'pnpm' },
    executeResults: {
      'start-server': { ok: true, data: { url: 'http://localhost:5200', port: 5200 } },
    },
    extraInit: captureInit,
  })
  await openOutput(page)
  await page.getByRole('button', { name: '一键安装并预览' }).click()
  await expect(page.locator('.nf-preview__text--ok')).toContainText('http://localhost:5200', {
    timeout: 8000,
  })
  const calls = await page.evaluate(
    () => (window as unknown as { __nfExecCalls: { name: string }[] }).__nfExecCalls,
  )
  // 只有 start-server——没有 bash 安装调用（负对照：撤跳过 → 这里会出现 bash）
  expect(calls.map((c) => c.name)).toEqual(['start-server'])
})

test('安装失败 EACCES → 权限分支文案 + 跳过可用', async ({ page }) => {
  await installMockBridge(page, {
    project: 'open',
    demo: { delivery: deliveredPkg },
    installEnv: { hasNodeModules: false, packageManager: 'npm' },
    executeResults: {
      bash: { ok: false, error: 'EACCES: permission denied, open /test/node_modules' },
    },
    extraInit: captureInit,
  })
  await openOutput(page)
  await page.getByRole('button', { name: '一键安装并预览' }).click()
  const err = page.locator('.nf-preview__error')
  await expect(err).toContainText('没有写入权限', { timeout: 8000 })
  await expect(page.getByRole('button', { name: '跳过（仅编辑代码）' })).toBeVisible()
  // 跳过 → 状态可见且不重试
  await page.getByRole('button', { name: '跳过（仅编辑代码）' }).click()
  await expect(page.locator('.nf-preview__text')).toContainText('已跳过安装')
})

test('启动失败 EADDRINUSE → 端口分支「换个端口并重试」；再次启动成功', async ({ page }) => {
  await installMockBridge(page, {
    project: 'open',
    demo: { delivery: deliveredPkg },
    installEnv: { hasNodeModules: true, packageManager: 'npm' },
    // 首次 start-server 报 EADDRINUSE，第二次成功——executeSource 闭包计数
    executeSource: `
      async (name, args, opts) => {
        if (name === 'start-server') {
          window.__nfStartCount = (window.__nfStartCount || 0) + 1
          return window.__nfStartCount === 1
            ? { ok: false, error: 'start-server: listen EADDRINUSE: address already in use :::5173' }
            : { ok: true, data: { url: 'http://localhost:5201', port: 5201 } }
        }
        if (name === 'bash' && !(opts && opts.approved)) return { ok: false, needApproval: true, error: 'need approval' }
        return { ok: true, data: {} }
      }`,
    extraInit: captureInit,
  })
  await openOutput(page)
  await page.getByRole('button', { name: '一键安装并预览' }).click()
  await expect(page.locator('.nf-preview__error')).toContainText('端口被占用', { timeout: 8000 })
  await page.getByRole('button', { name: '换个端口并重试' }).click()
  await expect(page.locator('.nf-preview__text--ok')).toContainText('http://localhost:5201', {
    timeout: 8000,
  })
  await expect
    .poll(() =>
      page.evaluate(() => (window as unknown as { __nfStartCount: number }).__nfStartCount),
    )
    .toBe(2)
})

test('交付包已关闭 → 不显示安装区块（负对照：撤条件 → 用例红）', async ({ page }) => {
  await installMockBridge(page, {
    project: 'open',
    demo: { delivery: { ...deliveredPkg, status: 'closed' } },
    installEnv: { hasNodeModules: false, packageManager: 'npm' },
    extraInit: captureInit,
  })
  await openOutput(page)
  await expect(page.getByRole('button', { name: '一键安装并预览' })).toHaveCount(0)
})
