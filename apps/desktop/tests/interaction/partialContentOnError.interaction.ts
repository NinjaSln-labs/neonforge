// 2026-11-29 审计修复（P1-3-14）：重试耗尽用错误文案**整体覆写**已推送的半截回答。
// 用户看到的是「刚才出错了」，而不是「已经说了这些 + 中途断了」。
import { test, expect, type Page } from '@playwright/test'
import { gotoStart } from './scenarios'

/** 先推半截内容，再返回错误（模拟中途断流）。
 *  用 key-invalid 而非 service：service 会触发一次自动续跑，把这条路径藏起来。 */
async function mockPartialThenError(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const chat = { cb: null as null | ((c: unknown) => void) }
    ;(window as unknown as { neonforge: unknown }).neonforge = {
      version: 'test',
      config: {
        hasKey: async () => true,
        getProvider: async () => 'commandcode',
        setKey: async () => {},
        clearKey: async () => {},
        listProviders: async () => [],
      },
      workspace: {
        openFolder: async () => '/test',
        listDir: async () => [],
        readFile: async (p: string) => ({ ok: true, content: '// ' + p }),
        updateProjectTitle: async () => ({ ok: true }),
      },
      gateway: {
        validate: async () => ({ ok: true }),
        activeModel: async () => ({
          providerId: 'commandcode',
          providerLabel: 'Command Code',
          upstream: 'deepseek/deepseek-v4.1-flash',
          shortName: 'deepseek-v4.1-flash',
        }),
        streamChat: async () => {
          chat.cb?.({ type: 'content', text: '这是已经说出去的一半' })
          return { ok: false, error: 'invalid-key', errorType: 'key-invalid' as const }
        },
        onStreamChunk: (cb: (c: unknown) => void) => {
          chat.cb = cb
          return () => {
            chat.cb = null
          }
        },
      },
      tools: { list: async () => [], execute: async () => ({ ok: true }) },
      chatLog: { log: async () => {} },
      session: { setPlanConfirmed: async () => ({ ok: true }) },
      plannedFiles: {
        load: async () => ({ files: [], approved: false }),
        add: async () => ({ files: [], approved: true }),
        reset: async () => ({ files: [], approved: false }),
      },
    }
  })
}

async function enter(page: Page): Promise<void> {
  await gotoStart(page)
  await expect(page.locator('.nf-start')).toBeVisible()
  await page.getByRole('button', { name: '打开已有项目' }).click()
  await page.waitForSelector('.nf-chat__input textarea')
}

test('错误时保留已推送的半截回答（不是整体覆写成错误文案）', async ({ page }) => {
  await mockPartialThenError(page)
  await enter(page)
  await page.locator('.nf-chat__input textarea').fill('说点什么')
  await page.locator('.nf-chat__input textarea').press('Meta+Enter')

  const body = page.locator('.nf-msg--assistant .nf-msg__body').last()
  // 关键：半截回答仍在
  await expect(body).toContainText('这是已经说出去的一半', { timeout: 10000 })
  // 且错误提示是**追加**的，不是替换
  await expect(body).toContainText('API Key 好像失效了', { timeout: 10000 })
})
