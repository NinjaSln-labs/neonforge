// 2026-12-01 全量审计 D-12 的原测试（「第 40 回合 → 强制澄清卡」）已被 2026-12-04 的用户裁定取代：
// **长程任务不应该限制回合**——回合数不是产品终止条件（产品目的是完成任务，
// 或证明任务推进不下去转人工）。T4 回合数分支与 runChat 的 depth>40 静默停摆保护都已删除，
// 推进不下去的判定下沉到领域层 detectChainStall（连续无产出 → 升级 → 转人工，见 agentLoop.test.ts）。
//
// 本测试锁定新语义：一条**持续有产出**的工具链能跑过旧上限（40 回合）而**不被任何回合数闸门打断**
// ——旧实现里「到点弹强制澄清卡 / 静默停摆」的行为不再发生，且任务能正常收口到已解决卡。
//
// 构造：模型每轮 write 一个不同的文件（write 成功 = 副作用产出 → detectChainStall 计数重置），
// 42 轮动作后提交完成声明。若存在回合数硬闸，链会在第 40 轮被掐断 → 到不了已解决卡。
// 注意：方案清单必须涵盖全部 42 个文件——计划外 write 会走授权卡（链停在等用户，测不到回合语义）。
import { test, expect } from '@playwright/test'
import { installMockBridge, chunk, toolCall } from './mockBridge'
import { compose, goalConfirm, planPropose, startFromScratch } from './scenarios'
import { expectVisible } from '../helpers/assertions'

test('长程无回合上限：42 轮持续有产出 → 正常交付（不被回合数打断）', async ({ page }) => {
  test.setTimeout(240_000)
  // 42 轮工具动作，每轮写不同文件（不同参数 → 不触发同工具重复检测；write 成功 → 不算停滞）
  const rounds = []
  const planFiles = []
  for (let i = 0; i < 42; i++) {
    rounds.push([toolCall.write(`/test/f${i}.txt`, `v${i}`), chunk.done()])
    planFiles.push(`/test/f${i}.txt`)
  }
  const h = await installMockBridge(page, {
    project: 'none',
    script: compose(
      goalConfirm('写 42 个文件'),
      planPropose(planFiles),
      rounds,
      // 完成声明：纯逻辑核验（mock 无 completion.verify）——'ls' 是系统可代跑的只读命令
      [
        [
          toolCall.reportCompletion('42 个文件已写完', [{ command: 'ls', passed: true }]),
          chunk.done(),
        ],
      ],
    ),
    extraInit: `
      window.__nfForced = [];
      bridge.timeline = { log: async (e) => { if (e && e.type === 'dialogue.forced_clarify') window.__nfForced.push(e); } };
    `,
  })
  await startFromScratch(page, '连续写 42 个文件')
  await expectVisible(page.getByRole('button', { name: '确认目标' }), 10_000)
  await page.getByRole('button', { name: '确认目标' }).click()
  await expectVisible(page.getByRole('button', { name: '确认执行' }), 10_000)
  await page.getByRole('button', { name: '确认执行' }).click()

  // 旧实现：第 40 轮必然弹强制澄清卡（或静默停摆）。新语义：42 轮跑完且正常收口到已解决卡。
  await expectVisible(page.getByRole('button', { name: '已解决' }), 200_000)
  await expect(page.locator('.nf-forcedcard')).toHaveCount(0)
  const forced = (await h.readCapture<Array<{ type: string }>>('__nfForced')) ?? []
  expect(forced).toHaveLength(0)
})
