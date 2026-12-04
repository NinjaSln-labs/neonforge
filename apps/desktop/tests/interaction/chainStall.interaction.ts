// 2026-12-04（替代旧 depth>=40 回合硬闸）：工具链停滞判定（detectChainStall）的产线时序。
//
// 语义：长程任务的终止条件只有「任务完成」和「任务证明推进不下去」——回合数不是闸门。
// 「推进不下去」在工具链上由 detectChainStall 判定：
//   连续 8 轮无副作用产出（read/search 等只读动作不算进展）→ escalate（silent 补催）
//   升级 2 次仍无产出（即第 24 轮）→ needs-human（状态栏提示，链停等用户）
//   任一轮有副作用产出 → 计数与升级次数全部重置
//
// 本测试同时锁住 `send()` 的重置边界：silent（系统补催）**不是用户干预**——
// 若 silent send 也清空 chainStallRef，escalate 一发出就丢掉升级计数，
// needs-human 永远不可达（升级无界），本测试会等不到 needs-human 转红。
//
// 构造：方案确认后 defaultRound 恒为只读 read（read 豁免同工具重复检测——模型合理排查），
// 链自然走到 8/16 轮 escalate、24 轮 needs-human。三处补催的 silent send 各消耗一轮剧本。
import { expect, test } from '@playwright/test'
import { installMockBridge, chunk, toolCall } from './mockBridge'
import { compose, goalConfirm, planPropose, startFromScratch } from './scenarios'
import { expectVisible } from '../helpers/assertions'

type TlogEvent = { type: string; detail?: Record<string, unknown> }

test('工具链停滞：连续 24 轮只读无产出 → 2 次补催后转人工（不按回合数掐断）', async ({ page }) => {
  test.setTimeout(180_000)
  const h = await installMockBridge(page, {
    project: 'none',
    // 方案确认后的每一轮都是只读 read（无副作用产出）——链走到停滞阈值
    defaultRound: [toolCall.read('/test/a.txt'), chunk.done()],
    executeResults: { read: { ok: true, data: 'x' } },
    extraInit: `
      window.__nfStallTlog = [];
      bridge.timeline = { log: async (e) => { if (e) window.__nfStallTlog.push(e) } };
    `,
    script: compose(goalConfirm('排查一个性能问题'), planPropose(['/test/a.txt'])),
  })
  await startFromScratch(page, '排查一下页面卡顿')
  await expectVisible(page.getByRole('button', { name: '确认目标' }), 10_000)
  await page.getByRole('button', { name: '确认目标' }).click()
  await expectVisible(page.getByRole('button', { name: '确认执行' }), 10_000)
  await page.getByRole('button', { name: '确认执行' }).click()

  // 8 轮只读 → escalate #1；16 轮 → escalate #2；24 轮 → needs-human（转人工，链停）。
  // 若 silent 补催错误地重置停滞窗口，escalate 会无限重复、needs-human 永不出现 → 此处超时转红。
  const countType = async (type: string): Promise<number> =>
    ((await h.readCapture<TlogEvent[]>('__nfStallTlog')) ?? []).filter(
      (e) => e.type === type && e.detail?.source === 'chain-stall',
    ).length
  await expect
    .poll(() => countType('stuck.escalated'), { timeout: 120_000, intervals: [300] })
    .toBe(2)
  await expect
    .poll(() => countType('stuck.needs_human'), { timeout: 60_000, intervals: [300] })
    .toBe(1)

  // 转人工 = 状态栏非侵入提示（不进对话流）——用户能看见的收敛信号
  await expect(page.locator('.nf-statusbar')).toContainText('搭档连续很多轮没有产出任何改动', {
    timeout: 10_000,
  })
  // 链已停：不再有新的工具轮（工作态释放，等用户指令）
  await expect(page.locator('.nf-statusbar')).not.toContainText('搭档处理中', { timeout: 10_000 })
})
