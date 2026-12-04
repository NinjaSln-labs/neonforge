// D-23（2026-12-01 全量审计；2026-12-04 ADR-022 补语）：有未决授权卡时延后压缩。
//
// 压缩会把历史视图切成「摘要 + 尾部」——待授权卡若落在被压缩区间，模型侧再也看不到
// 那个工具调用的上下文，且 UI 侧对账 effect 可能在重写存档的旧实现里静默清掉 pending。
// 修法：压缩入口先查 hasUnresolvedApproval——有未决卡就跳过本轮压缩（上下文原样发送），
// 用户处理完授权后下一轮再压。
//
// 2026-12-04 更新：触发线改为 token 预算制（128K 窗口的 60% ≈ 76.8K token）。
// 种入的存档改成 **token 重** 的工具轮（旧版 120 条短消息在新规则下只有几百 token，不再触发——
// 那样正对照永远红，测不到任何东西）。
import { test, expect } from '@playwright/test'
import { installMockBridge, chunk } from './mockBridge'
import { gotoStart, sendChat } from './scenarios'

/** token 重的种子：12 轮 × 4000 汉字工具结果 ≈ 48K token——不够；再加 6 轮 ≈ 72K…仍不够。
 *  用 20 轮 ≈ 80K > 76.8K 触发线。 */
const ROUNDS = 20
const FILE_BODY = '文件正文'.repeat(1000)

/** 种子长历史；withApproval 时末条 assistant 消息挂未决授权卡 */
async function seedHistory(page: import('@playwright/test').Page, withApproval: boolean) {
  await page.addInitScript(
    ({ rounds, fileBody, withApproval }) => {
      const messages: Array<Record<string, unknown>> = []
      for (let i = 0; i < rounds; i++) {
        messages.push({ role: 'user', content: `第 ${i} 轮`, status: 'done', id: `u-${i}` })
        messages.push({
          role: 'assistant',
          content: '',
          status: 'done',
          id: `a-${i}`,
          toolCalls: [
            {
              name: 'read',
              args: { path: `/test/f${i}.ts` },
              status: 'done',
              id: `tc-${i}`,
              rawResult: fileBody,
            },
          ],
        })
      }
      if (withApproval) {
        messages.push({
          role: 'assistant',
          content: '',
          status: 'done',
          id: 'seed-approval',
          toolCalls: [
            {
              name: 'write',
              args: { path: '/test/a.ts' },
              status: 'need-approval',
              id: 'tc-approval',
            },
          ],
        })
      }
      localStorage.setItem('nf-session:/test', JSON.stringify({ version: 2, messages }))
    },
    { rounds: ROUNDS, fileBody: FILE_BODY, withApproval },
  )
}

const compactRecorderInit = `
  window.__nfCompactCalls = 0;
  bridge.compaction = {
    compact: async () => {
      window.__nfCompactCalls++;
      return { ok: false, error: 'stub' };
    },
  };
`

test('D-23 正对照：无未决授权卡 → 长历史触发压缩（证明测试构造确实走到压缩入口）', async ({
  page,
}) => {
  const h = await installMockBridge(page, {
    project: 'open',
    defaultRound: [chunk.content('好'), chunk.done()],
    extraInit: compactRecorderInit,
  })
  await seedHistory(page, false)
  await gotoStart(page)
  await page.getByRole('button', { name: '打开已有项目' }).click()
  await sendChat(page, '继续')
  // 负对照：去掉 hasUnresolvedApproval 守卫时本用例不受影响（它锁的是测试构造有效）
  await expect.poll(() => h.readCapture<number>('__nfCompactCalls'), { timeout: 10000 }).toBe(1)
})

test('D-23：未决授权卡在历史里 → 本轮压缩延后（卡不会被拍平丢失）', async ({ page }) => {
  const h = await installMockBridge(page, {
    project: 'open',
    defaultRound: [chunk.content('好'), chunk.done()],
    extraInit: compactRecorderInit,
  })
  await seedHistory(page, true)
  await gotoStart(page)
  await page.getByRole('button', { name: '打开已有项目' }).click()
  await sendChat(page, '继续')
  // 等回合完整结束（正对照里压缩调用在回合内发生）
  await expect(page.locator('body')).toContainText('好', { timeout: 10000 })
  await page.waitForTimeout(1000)
  // 负对照：去掉 hasUnresolvedApproval 守卫 → compact 被调用（=1）→ 本断言红
  expect(await h.readCapture<number>('__nfCompactCalls')).toBe(0)
  // 授权请求仍在（pending='approval' 未被对账清掉——状态栏是稳定锚点）
  await expect(page.locator('.nf-statusbar')).toContainText('有操作待你批准')
})
