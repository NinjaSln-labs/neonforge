// 2026-12-01 全量审计 D-23：有未决授权卡时延后压缩。
//
// 压缩先 buildHistory（消息映射为 {role, content}，工具状态被拍平）→ compact → 把 kept
// 区间重写成纯文本消息（toolCalls 丢失）。待授权卡若落在被压缩区间：
//   ① 卡从 UI 消失；② 对账 effect 看到「没有授权卡」→ 静默清掉 pending='approval'。
// 用户的授权决定凭空蒸发，模型侧永远等不到恢复。
//
// 修法：压缩入口先查 hasUnresolvedApproval——有未决卡就跳过本轮压缩（上下文原样发送），
// 用户处理完授权后下一轮再压。
//
// 构造：种入 >100 条消息（触发压缩阈值），对比「带未决卡 / 不带未决卡」两种预置下
// compaction.compact 是否被调用。
// 注意：extra 是 JSON 序列化（函数会被丢掉），所以用 extraInit 源片段覆盖 bridge.compaction。
import { test, expect } from '@playwright/test'
import { installMockBridge, chunk } from './mockBridge'
import { gotoStart, sendChat } from './scenarios'

const LONG_HISTORY = 120

/** 种入长历史；withApproval 时其中一条 assistant 消息挂未决授权卡 */
async function seedHistory(page: import('@playwright/test').Page, withApproval: boolean) {
  await page.addInitScript(
    ({ count, withApproval }) => {
      const messages: Array<Record<string, unknown>> = []
      for (let i = 0; i < count; i++) {
        messages.push({ role: 'user', content: `消息 ${i}`, status: 'done', id: `seed-${i}` })
      }
      if (withApproval) {
        messages.push({
          role: 'assistant',
          content: '',
          status: 'done',
          id: 'seed-approval',
          toolCalls: [
            { name: 'write', args: { path: '/test/a.ts' }, status: 'need-approval', id: 'tc1' },
          ],
        })
      }
      localStorage.setItem('nf-session:/test', JSON.stringify({ version: 2, messages }))
    },
    { count: LONG_HISTORY, withApproval },
  )
}

const compactRecorderInit = `
  window.__nfCompactCalls = 0;
  bridge.compaction = {
    compact: async () => {
      window.__nfCompactCalls++;
      return { ok: false, error: 'stub' }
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
  // 授权请求仍在（pending='approval' 未被压缩后的对账清掉——状态栏是稳定锚点）
  await expect(page.locator('.nf-statusbar')).toContainText('有操作待你批准')
})
