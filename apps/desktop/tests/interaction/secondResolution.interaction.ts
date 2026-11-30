// 2026-11-30 全量审计 P1-1：同一任务内第二次完成必须也能弹「已解决」卡
//
// resolution 确认后 `resolutionConfirmed` 保持 true：
//   - goal 确认（换目标）会重置（conversationState.ts:193）
//   - plan 确认**不会**重置（conversationState.ts:200-213 只写 goal/plan/plannedFiles）
//   - A-025 只重置 planConfirmed（line 216-218）
//
// 于是同一目标下的追加工作（用户说「再加个导出」→ 模型直接 propose_plan，不提新目标）：
//   确认方案 → 写文件 → report_completion 证据通过 → useEvidenceVerification 直接
//   `setPendingState('resolution')`（不查确认位）→ 但解决卡渲染条件要求
//   `!stateRef.current.resolutionConfirmed`（ConversationPanel.tsx:939）→ 卡不渲染 →
//   shouldStopContinuation 因 pending≠none 冻结续聊 → 用户只看到「搭档处理中」，
//   没有任何可点的卡，只有主动打字才能解开。
//
// 修复：再次置位 resolution 前重新打开确认位（语义 = 又一次完成声明是新的可确认解决点）。
//
// 负对照记录（2026-11-30）：把 `if (stateRef.current.resolutionConfirmed)` 短路成 `if (false && …)`
// → 本测试在第二个「已解决」断言处 20s 超时转红。最初版本写成「新目标 → 确认目标 → …」，
// 即使没有修复也绿——因为 goal 确认分支本来就重置 resolutionConfirmed；已改成同目标追加路径。
import { test, expect } from '@playwright/test'
import { installMockBridge, chunk, toolCall } from './mockBridge'
import { compose, goalConfirm, planPropose, startFromScratch, sendChat } from './scenarios'

test('P1-1：同一目标下追加工作完成，「已解决」卡仍能弹出并可确认', async ({ page }) => {
  await installMockBridge(page, {
    project: 'none',
    script: compose(
      // ── 第一段：目标 → 方案 → 写 → 完成声明（证据通过）──────────────
      goalConfirm('做一个导出工具'),
      planPropose(['/test/a.ts']),
      [[toolCall.write('/test/a.ts', 'a'), chunk.done()]],
      [
        [
          toolCall.reportCompletion('第一段完成', [
            { command: 'ls', output: 'a.ts', passed: true },
          ]),
          chunk.done(),
        ],
      ],
      // 点「已解决」后模型收尾回复
      [[chunk.content('第一段收尾。'), chunk.done()]],
      // ── 第二段（同一目标，不重提目标）：追加工作的方案提议 ──────────
      [
        [
          toolCall.proposePlan('追加导出', [{ path: '/test/b.ts', reason: '追加模块' }]),
          chunk.done(),
        ],
      ],
      [[toolCall.write('/test/b.ts', 'b'), chunk.done()]],
      [
        [
          toolCall.reportCompletion('第二段完成', [
            { command: 'ls', output: 'b.ts', passed: true },
          ]),
          chunk.done(),
        ],
      ],
    ),
  })
  await startFromScratch(page)

  // 第一段走到「已解决」
  await sendChat(page, '做一个导出工具')
  await expect(page.getByRole('button', { name: '确认目标' })).toBeVisible({ timeout: 15000 })
  await page.getByRole('button', { name: '确认目标' }).click()
  await expect(page.getByRole('button', { name: '确认执行' })).toBeVisible({ timeout: 15000 })
  await page.getByRole('button', { name: '确认执行' }).click()
  await expect(page.getByRole('button', { name: '已解决' })).toBeVisible({ timeout: 20000 })
  await page.getByRole('button', { name: '已解决' }).click()

  // 第二段：用户追加需求（不提新目标——模型直接提议方案）
  await sendChat(page, '再加一个导出模块')
  await expect(page.getByRole('button', { name: '确认执行' })).toBeVisible({ timeout: 15000 })
  await page.getByRole('button', { name: '确认执行' }).click()

  // 关键断言：第二次完成必须也能弹卡（修复前这里永远等不到——
  // pending 已置位但 resolutionConfirmed 仍为 true，卡被渲染条件挡掉）
  await expect(page.getByRole('button', { name: '已解决' })).toBeVisible({ timeout: 20000 })
  // 并可确认（证明不是一张不可操作的死卡）
  await page.getByRole('button', { name: '已解决' }).click()
  // 确认的确定性终态：卡消失
  await expect(page.getByRole('button', { name: '已解决' })).toHaveCount(0, { timeout: 10000 })
})
