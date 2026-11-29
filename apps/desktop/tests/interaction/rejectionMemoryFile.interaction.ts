// 2026-11-29 审计修复（P1-3-3）：拒绝记忆对 write/edit 原本完全失效。
// 根因是 subject 用 `command ?? path` 推导，而文件类动作的 args 里 command 恒为空串（非 nullish），
// 会把 path 整个压掉 → 登记出 subject:'' 的垃圾记录 → 用户拒绝过的文件重试仍然重新弹卡。
//
// 这里走真实 UI 路径（DOM 点击 + 真实 renderer 代码），而不是只断言领域函数：
// 领域层单测证明「匹配逻辑对」，这条证明「登记侧送进来的对象对」——两处曾各有一个 `??`。
import { test, expect } from '@playwright/test'
import { installMockBridge, chunk, toolCall } from './mockBridge'
import { startFromScratch, sendChat } from './scenarios'

const FILE = '/test/app.ts'

test('拒绝写入清单内文件后重试同文件 → 拒绝记忆短封（不再弹授权卡）', async ({ page }) => {
  const h = await installMockBridge(page, {
    project: 'none',
    trustMode: 'strict', // 严格档：清单内 write 仍逐次授权（standard 会自动放行，测不出拒绝记忆）
    manualEmit: true,
    extraInit: `
      window.__nfGateDenied = [];
      bridge.timeline = { log: async (e) => {
        if (e && e.type === 'gate.denied') window.__nfGateDenied.push(e);
      } };
    `,
  })
  await startFromScratch(page)
  await sendChat(page, '做个待办应用')
  await h.emit([chunk.tool('propose_goal', { statement: '做一个待办应用' }), chunk.done()])
  await expect(page.getByRole('button', { name: '确认目标' })).toBeVisible({ timeout: 10000 })
  await page.getByRole('button', { name: '确认目标' }).click()
  await expect(
    page.locator('.nf-msg--assistant .nf-msg__body').filter({ hasText: '搭档处理中' }),
  ).toBeVisible({ timeout: 5000 })
  await h.emit([
    chunk.tool('propose_plan', {
      summary: '单页方案',
      files: [{ path: FILE, reason: '入口' }],
    }),
    chunk.done(),
  ])
  await expect(page.getByRole('button', { name: '确认执行' })).toBeVisible({ timeout: 10000 })
  await page.getByRole('button', { name: '确认执行' }).click()
  await page.waitForTimeout(300)

  // 第一次写：严格档要求授权
  await h.emit([toolCall.write(FILE, 'v1'), chunk.done()])
  await expect(page.locator('.nf-toolcall__hint')).toContainText('需要授权', { timeout: 10000 })
  const before = (await h.readCapture<unknown[]>('__nfGateDenied')) ?? []
  expect(before).toHaveLength(0)

  // 用户拒绝
  await page.locator('.nf-toolcall__reject').last().click()
  // 模型重试**同一个文件**
  await sendChat(page, '继续')
  await h.emit([toolCall.write(FILE, 'v2'), chunk.done()])

  // 应被拒绝记忆短封：未执行，且不再弹授权卡
  await expect(page.locator('.nf-toolcall--done').last()).toContainText('未执行', {
    timeout: 10000,
  })
  await expect(page.getByRole('button', { name: '拒绝' })).toHaveCount(0)

  await expect
    .poll(async () => ((await h.readCapture<unknown[]>('__nfGateDenied')) ?? []).length)
    .toBe(1)
  const events =
    (await h.readCapture<Array<{ detail: { name: string; gate: string; reason: string } }>>(
      '__nfGateDenied',
    )) ?? []
  expect(events[0]?.detail).toMatchObject({ name: 'write', gate: 'rejection-memory' })
  expect(events[0]?.detail.reason).toContain('拒绝记忆')
})
