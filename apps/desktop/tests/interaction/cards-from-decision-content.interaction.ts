// S3 renderer 接线场景（设计 §6 S3——卡渲染从 decisionContent 派生 + 方案卡/拒绝原因 UI）
// 场景：
//   1. 方案卡渲染 PlanProposal 三要素（文件清单含原因/关键假设/验证计划）
//   2. 拒绝原因收集（拒绝带 kind → 状态回退 + 模型收到方向）
//   3. 触发权切换：卡内容来自 decisionContent（pending 时唯一来源）
// 装配：MockBridge 工厂 + 场景装配器（T0 基建——旧基建 S3 迁移后本文件为新场景承载）
import { test, expect } from '@playwright/test'
import { installMockBridge, chunk, toolCall, type StreamChunk } from './mockBridge'
import {
  compose,
  goalConfirm,
  mergedPlanProposeLines,
  planPropose,
  planProposeWithApproval,
  startFromScratch,
  sendChat,
  enterWorkspace,
} from './scenarios'
import { expectVisible, expectText } from '../helpers/assertions'

test('S3-1：方案卡渲染 PlanProposal 三要素（文件含原因/关键假设/验证计划）', async ({ page }) => {
  await installMockBridge(page, {
    project: 'none',
    script: compose(goalConfirm('做一个待办清单应用'), [
      // V1.5 S3：方案提议走 propose_plan 工具（三要素经 args 传入——卡渲染同 decisionContent 派生）
      [
        toolCall.proposePlan(
          '待办清单应用',
          [
            { path: 'src/App.tsx', reason: '核心组件' },
            { path: 'src/store.ts', reason: '状态管理' },
          ],
          {
            assumptions: ['使用 React 19', '不引入新依赖'],
            verification_plan: ['npx tsc --noEmit', 'npx vitest run'],
          },
        ),
        chunk.done(),
      ],
    ]),
  })
  await startFromScratch(page, '做个待办应用')
  // 方案卡出现（确认执行按钮）——S3：内容从 decisionContent 派生
  await expectVisible(page.getByRole('button', { name: '确认执行' }), 10000)
  // 三要素可见：文件清单（含原因）/ 关键假设 / 验证计划
  await expectText(page.locator('.nf-confirmcard'), 'src/App.tsx（核心组件）', 5000)
  await expectText(page.locator('.nf-confirmcard'), 'src/store.ts（状态管理）', 5000)
  await expectText(page.locator('.nf-confirmcard'), '关键假设', 5000)
  await expectText(page.locator('.nf-confirmcard'), '使用 React 19', 5000)
  await expectText(page.locator('.nf-confirmcard'), '验证计划', 5000)
  await expectText(page.locator('.nf-confirmcard'), 'npx tsc --noEmit', 5000)
  // 确认执行 → 卡消失（决策点走完）
  await page.getByRole('button', { name: '确认执行' }).click()
  await expectText(page.locator('.nf-chat__list'), '确认，按方案执行', 10000)
})

test('S3-2：拒绝方案带原因 → 卡隐藏 + 模型收到方向（拒绝原因收集）', async ({ page }) => {
  await installMockBridge(page, {
    project: 'none',
    script: compose(goalConfirm('做一个待办清单应用'), [
      [
        toolCall.proposePlan('待办清单应用', [{ path: 'src/App.tsx', reason: '核心组件' }], {
          assumptions: ['使用 React 19'],
          verification_plan: ['npx tsc --noEmit'],
        }),
        chunk.done(),
      ],
    ]),
  })
  await startFromScratch(page, '做个待办应用')
  await expectVisible(page.getByRole('button', { name: '确认执行' }), 10000)
  // 拒绝（带原因——S3 UI 预设 kind + 可选文本）
  await page.getByRole('button', { name: '修改方案' }).click()
  // 卡隐藏（拒绝后不残留——坑 101 根治）
  await expect(page.getByRole('button', { name: '确认执行' })).toHaveCount(0)
  // 模型收到方向性反馈（send 内容含拒绝语义）
  await expectText(page.locator('.nf-chat__list'), '方案需要调整', 10000)
})

// P3b（ADR-024）：旧模型残留 propose_goal 调用 → fail-closed 拦截——不产卡、不置 pending、
// 不执行兄弟工具；回引导文本要求改用 propose_plan（合并卡唯一入口）。
test('P3b-旧工具拦截：propose_goal 残留调用 → 无卡 + 协议降级打点 + 引导 propose_plan', async ({
  page,
}) => {
  await installMockBridge(page, {
    project: 'none',
    capture: { chatCount: true },
    extraInit: `
      const tlogsLegacy = []
      window.__tlogsLegacy = tlogsLegacy
      bridge.timeline = { log: async (evt) => { tlogsLegacy.push(evt) } }
    `,
    script: compose(
      // 模型用旧工具 propose_goal（已退场）
      [
        [
          toolCall.proposeGoal('做一个待办清单应用', ['用 React 实现', '数据存 localStorage']),
          chunk.done(),
        ],
      ],
    ),
  })
  await startFromScratch(page, '做个待办应用')
  // 不产目标卡 / 方案卡（fail-closed——不置 pending）
  await expect(page.getByRole('button', { name: '确认目标' })).toHaveCount(0)
  await expect(page.getByRole('button', { name: '确认执行' })).toHaveCount(0)
  // 引导文本回灌（propose_plan 口径）
  await expectText(page.locator('.nf-chat__list'), 'propose_plan', 10000)
  // 协议降级打点（marker=goal-tool-retired）
  await expect
    .poll(
      async () =>
        (
          (await page.evaluate(
            () =>
              (
                window as unknown as {
                  __tlogsLegacy: Array<{ type: string; detail?: { marker?: string } }>
                }
              ).__tlogsLegacy,
          )) ?? []
        ).filter(
          (l) => l.type === 'protocol.text_fallback' && l.detail?.marker === 'goal-tool-retired',
        ).length,
      { timeout: 10000 },
    )
    .toBeGreaterThanOrEqual(1)
})

test('S3-3b：无 decisionContent 不弹卡——纯文本含标记但解析失败（C3 降级）不产生决策点', async ({
  page,
}) => {
  await installMockBridge(page, {
    project: 'none',
    script: compose(
      // 消息含【执行方案】标记但无合法文件行 → parsePlanProposal 返回 malformed → 无快照 → 卡不弹
      [[chunk.content('【执行方案】\n我先分析一下再动手。'), chunk.done()]],
    ),
  })
  await startFromScratch(page, '做个待办应用')
  // 无目标卡（goal 未提议——第一条消息不是目标确认）
  // 无方案卡（plan 解析失败——C3 降级：不产生决策点）
  await page.waitForTimeout(2500)
  await expect(page.getByRole('button', { name: '确认执行' })).toHaveCount(0)
})

// ADR-010 阈值覆盖（9f70c0b）：rejectStreak 1 → loop-guard 注入、2 → 强制澄清卡——
// 旧 §4.1「3 连拒 → .nf-reject-overflow」被强制卡先行截断（overflow 提示保留为更深层兜底：
// 拒绝 system_clarify 卡等路径 streak 仍可到 3）
// 2026-11-23 真机死锁回归（approve-files-write 301s 停等）：模型**直接 write（未 propose_plan）**，
// renderer 拦下（gate=confirm）。P3b（ADR-024）：无可复用方案时不造空卡（空清单方案确认后
// sessionGate 空清单门必死）——改为一次性引导催 propose_plan。
// 锁：被拦副作用工具仍触发 plan 决策点信号（催 propose_plan 引导可观察），且绝不造空方案卡。
test('S3-3c：直接 write 被拦 → 催 propose_plan 引导（不造空方案卡——P3b）', async ({ page }) => {
  await installMockBridge(page, {
    project: 'none',
    capture: { chatCount: true },
    // timeline 捕获：silent 引导不打进对话列表（是「系统引导中…」状态）——断言 nudge 打点
    extraInit: `
      const tlogsPH = []
      window.__tlogsPH = tlogsPH
      bridge.timeline = { log: async (evt) => { tlogsPH.push(evt) } }
    `,
    script: compose([[toolCall.write('result.txt', 'X'), chunk.done()]]),
  })
  await startFromScratch(page, '创建 result.txt')
  // 引导已发出（conversation.system_nudge source=plan-placeholder-missing 打点）
  await expect
    .poll(
      async () =>
        (
          (await page.evaluate(
            () =>
              (
                window as unknown as {
                  __tlogsPH: Array<{ type: string; detail?: Record<string, unknown> }>
                }
              ).__tlogsPH,
          )) ?? []
        ).filter((l) => l.type === 'conversation.system_nudge').length,
      { timeout: 10000 },
    )
    .toBeGreaterThanOrEqual(1)
  // 绝不造空方案卡（空清单方案确认后 sessionGate 空清单门必死——P3b 消除）
  await expect(page.getByRole('button', { name: '确认执行' })).toHaveCount(0)
  // 引导确实发出（chatCount ≥ 2：首轮 + silent 引导轮）
  await expect
    .poll(
      async () =>
        await page.evaluate(() => (window as unknown as { __nfChatCount: number }).__nfChatCount),
      { timeout: 10000 },
    )
    .toBeGreaterThanOrEqual(2)
})

// 2026-11-23 真机 reject-goal 死锁回归：方案已确认后模型再次 propose_plan（revised 方案）——
// 协议层幂等覆盖置 pending=plan + 新快照；旧卡渲染条件要求 !planConfirmed → 卡不渲染、pending 冻结。
// 锁：结构化方案快照（dcKind==='plan'）在 planConfirmed 后仍渲染（新提议需再确认）。
test('S3-3d：方案确认后模型重提议方案 → 新方案卡渲染（防 pending 冻结）', async ({ page }) => {
  await installMockBridge(page, {
    project: 'none',
    script: compose(
      goalConfirm('创建一个网页游戏'),
      [[toolCall.proposePlan('执行方案', [{ path: 'game.js', reason: '游戏入口' }]), chunk.done()]],
      [
        [
          toolCall.proposePlan('修订方案：改为两个文件', [
            { path: 'game.js', reason: '游戏入口' },
            { path: 'style.css', reason: '样式' },
          ]),
          chunk.done(),
        ],
      ],
    ),
  })
  await startFromScratch(page, '做个网页游戏')
  await expectVisible(page.getByRole('button', { name: '确认执行' }), 10000)
  await page.getByRole('button', { name: '确认执行' }).click()
  // 确认后模型重提议（新产品会置 pending=plan）——新方案卡必须再次可用
  await expectText(page.locator('.nf-confirmcard'), 'style.css', 10000)
  await expectVisible(page.getByRole('button', { name: '确认执行' }), 10000)
})

test('S3-4：拒绝超限回退——连续拒绝 2 次 → 强制澄清卡（不弹卡轰炸）', async ({ page }) => {
  await installMockBridge(page, {
    project: 'none',
    // 拒绝按钮 onClick 自动 send（inputRef+sendRef）驱动轮次——不需要测试内 sendChat
    script: compose(
      goalConfirm('做一个待办清单应用'),
      // V1.5 S3：方案重提议走 propose_plan 工具（重复提议幂等覆盖——rejectStreak 累积）
      [
        [
          toolCall.proposePlan('待办清单应用', [{ path: 'src/App.tsx', reason: '核心组件' }], {
            assumptions: ['使用 React 19'],
            verification_plan: ['npx tsc --noEmit'],
          }),
          chunk.done(),
        ],
      ],
      [
        [
          toolCall.proposePlan('待办清单应用', [{ path: 'src/App.tsx', reason: '核心组件' }], {
            assumptions: ['使用 React 19'],
            verification_plan: ['npx tsc --noEmit'],
          }),
          chunk.done(),
        ],
      ],
    ),
  })
  await startFromScratch(page, '做个待办应用')
  // 确认目标 → 方案卡
  // 第 1 次拒绝（自动 send「方案需要调整」→ loop-guard 注入 → 模型重提议 → 卡重现）
  await expectVisible(page.getByRole('button', { name: '确认执行' }), 15000)
  await page.getByRole('button', { name: '修改方案' }).click()
  // 第 2 次拒绝 → rejectStreak=2 → ADR-010 强制澄清卡（本回合不再调模型——卡轰炸被截断）
  await expectVisible(page.getByRole('button', { name: '确认执行' }), 15000)
  await page.getByRole('button', { name: '修改方案' }).click()
  await expectVisible(page.locator('.nf-forcedcard'), 15000)
})

// S4 完成证据对账场景（设计 §6 S4——已解决卡条件 = verifyCompletion 通过；证据不足不弹卡 + 回填引导）
// 装配：MockBridge + 轮次脚本（goal → plan → 执行 write（producedFiles 非空——resolution 卡渲染前提）→ 完成声明）
// 断言策略：verifyThenResolve 判定后引导 send 自动触发下一轮（~100ms）——「不弹卡」中间态窗口太窄——
// 用 evidence_missing 打点（timeline 捕获）+ chatCount（引导 send 确实发生）+ 最终弹卡 三重证明
// S4 场景 1a：证据不足（verification 空）→ validateProtocolArgs invalid（路径化错误——非 evidence_missing）
// → 不弹卡 + 结果文本回灌修参（maybeContinue 自动续轮消费完脚本——卡恒不出现）
test('S4-1a：证据不足（verification 空）→ 参数校验 invalid → 不弹已解决卡 + 结果文本回灌', async ({
  page,
}) => {
  await installMockBridge(page, {
    project: 'none',
    capture: { chatCount: true },
    script: compose(
      mergedPlanProposeLines('完成待办应用', ['/test/app.ts（核心）']),
      [[toolCall.write('/test/app.ts', 'x'), chunk.done()]], // 确认执行后写（producedFiles 非空）
      [
        [
          // 证据不足：verification 空数组 → validateProtocolArgs invalid（路径化错误——不弹卡、无 evidence_missing）
          toolCall.reportCompletion('完成了', []),
          chunk.done(),
        ],
      ],
      [
        [
          // 第二次空证据声明（由 maybeContinue 自动续轮触发）→ 同样 invalid → 不弹卡
          toolCall.reportCompletion('还是不够', []),
          chunk.done(),
        ],
      ],
    ),
  })
  await startFromScratch(page, '做个待办应用')
  await expectVisible(page.getByRole('button', { name: '确认执行' }), 10000)
  await page.getByRole('button', { name: '确认执行' }).click()
  // 完成声明（verification 空）→ 参数校验失败 → 工具卡 done + 结果文本含 verification（路径化错误回灌模型修参）
  await expect(
    page.locator('.nf-toolcall').filter({ hasText: 'report_completion' }).first(),
  ).toContainText('verification', { timeout: 15000 })
  // 已解决卡不出现（invalid 不置 resolution 决策点——不产生证据门判定）
  await expect(page.getByRole('button', { name: '已解决' })).toHaveCount(0)
  // 轮次计数（工具路径）：合并卡/write/report1/report2/自动续轮（无脚本静默轮）= 5——
  // P3b：goal 卡轮次随目标卡退场（旧 6 = goal+plan 两轮）
  // invalid 走结果文本回灌（不触发证据引导 send；maybeContinue 消费完脚本轮次后自然停）
  await expect
    .poll(
      async () =>
        await page.evaluate(() => (window as unknown as { __nfChatCount: number }).__nfChatCount),
      { timeout: 15000 },
    )
    .toBe(5)
})

// S4 场景 1b：证据不足（verification 空）→ 不弹卡 → 模型重输出带证据声明 → 已解决卡出现（回填引导闭环）
test('S4-1b：证据不足（verification 空）→ 不弹卡 → 模型重输出带证据声明 → 已解决卡出现', async ({
  page,
}) => {
  await installMockBridge(page, {
    project: 'none',
    script: compose(
      mergedPlanProposeLines('完成待办应用', ['/test/app.ts（核心）']),
      [[toolCall.write('/test/app.ts', 'x'), chunk.done()]],
      [
        [
          // 证据不足（第一轮）：verification 空 → 参数校验 invalid → 不弹卡（结果文本回灌）
          toolCall.reportCompletion('完成了', []),
          chunk.done(),
        ],
      ],
      [
        [
          // 自动续轮第二轮：带只读验证证据的完整声明 → verifyCompletion 通过 → 弹卡
          toolCall.reportCompletion('完成', [{ command: 'ls dist', passed: true }], []),
          chunk.done(),
        ],
      ],
    ),
  })
  await startFromScratch(page, '做个待办应用')
  await expectVisible(page.getByRole('button', { name: '确认执行' }), 10000)
  await page.getByRole('button', { name: '确认执行' }).click()
  // 第一轮空证据（invalid 不弹卡）→ 第二轮带证据声明 → 已解决卡出现
  await expectVisible(page.getByRole('button', { name: '已解决' }), 15000)
})

// S4 场景 2：证据完整 + 系统复核通过 → 直接弹已解决卡（V1a mock 核验 ok:true——verify 调用计数锁定 V1a 生效）
test('S4-2：证据完整 + 系统复核通过 → 已解决卡出现（V1a 接线）', async ({ page }) => {
  await installMockBridge(page, {
    project: 'none',
    // extraInit 逃生舱：mock V1a 系统核验（extra 经 JSON 序列化丢函数——此处直接改 bridge）
    extraInit: `
      let verifyCount = 0
      window.__verifyCount = () => verifyCount
      bridge.completion = {
        verify: async (commands) => {
          verifyCount++
          return {
            results: Object.fromEntries(commands.map((c) => [c, { ok: true, output: 'ok' }])),
            existing: [],
          }
        },
      }
    `,
    script: compose(
      mergedPlanProposeLines('完成待办应用', ['/test/app.ts（核心）']),
      [[toolCall.write('/test/app.ts', 'x'), chunk.done()]],
      [
        [
          toolCall.reportCompletion(
            '完成',
            [{ command: 'ls dist', output: 'ok', passed: true }],
            [],
          ),
          chunk.done(),
        ],
      ],
    ),
  })
  await startFromScratch(page, '做个待办应用')
  await expectVisible(page.getByRole('button', { name: '确认执行' }), 10000)
  await page.getByRole('button', { name: '确认执行' }).click()
  // 系统复核通过 → 已解决卡出现（不依赖引导）
  await expectVisible(page.getByRole('button', { name: '已解决' }), 15000)
  // V1a 真实生效：verify 被调用过（非纯逻辑路径）
  expect(
    await page.evaluate(() =>
      (window as unknown as { __verifyCount: () => number }).__verifyCount(),
    ),
  ).toBe(1)
})

// S4 场景 3：系统复核失败（模型自报 passed 被推翻）→ evidence_missing 打点 + 引导 → 重输出复核通过 → 卡出现
test('S4-3：系统复核失败推翻自报 → 不弹卡 + 引导 → 重输出复核通过 → 卡出现（V1a 拒绝侧）', async ({
  page,
}) => {
  await installMockBridge(page, {
    project: 'none',
    capture: { chatCount: true },
    // extraInit 逃生舱：timeline 捕获 + V1a mock（第一次复核失败、第二次通过——extra 经 JSON 序列化丢函数）
    extraInit: `
      const tlogs2 = []
      window.__tlogs2 = tlogs2
      bridge.timeline = { log: async (evt) => { tlogs2.push(evt) } }
      let verifyCount = 0
      window.__verifyCount2 = () => verifyCount
      bridge.completion = {
        verify: async (commands) => {
          verifyCount++
          const ok = verifyCount >= 2
          return {
            results: Object.fromEntries(commands.map((c) => [c, { ok, output: ok ? 'ok' : '失败' }])),
            existing: [],
          }
        },
      }
    `,
    script: compose(
      mergedPlanProposeLines('完成待办应用', ['/test/app.ts（核心）']),
      [[toolCall.write('/test/app.ts', 'x'), chunk.done()]],
      [
        [
          // 自报 passed 但系统复核失败 → verifyCompletion missing → 不弹卡 + 引导
          toolCall.reportCompletion('完成', [{ command: 'ls dist', passed: true }], []),
          chunk.done(),
        ],
      ],
      [
        [
          // 引导后重输出（再次自报）→ 第二次系统复核通过 → 弹卡
          toolCall.reportCompletion('完成', [{ command: 'ls dist', passed: true }], []),
          chunk.done(),
        ],
      ],
    ),
  })
  await startFromScratch(page, '做个待办应用')
  await expectVisible(page.getByRole('button', { name: '确认执行' }), 10000)
  await page.getByRole('button', { name: '确认执行' }).click()
  // 引导后重输出 → 第二次复核通过 → 卡出现（第一次失败不弹卡的证据 = evidence_missing 打点）
  await expectVisible(page.getByRole('button', { name: '已解决' }), 15000)
  // A-015：对账引导不经用户气泡——时间线 conversation.system_nudge（flush 可能晚于弹卡）
  await expect
    .poll(
      async () =>
        page.evaluate(() =>
          ((window as unknown as { __tlogs2: { type: string }[] }).__tlogs2 ?? []).some(
            (l) => l.type === 'conversation.system_nudge',
          ),
        ),
      { timeout: 5000 },
    )
    .toBe(true)
  const tlogs = await page.evaluate(() => (window as unknown as { __tlogs2: unknown[] }).__tlogs2)
  const nudge = tlogs.find((l) => (l as { type: string }).type === 'conversation.system_nudge') as
    { detail?: { kind?: string } } | undefined
  expect(nudge?.detail?.kind).toBe('evidence')
  // evidence_missing 打点（第一次复核失败——missing 含 verification:ls dist）
  const ev = tlogs.find((l) => (l as { type: string }).type === 'completion.evidence_missing') as
    { detail?: { ok?: boolean; missing?: string[] } } | undefined
  expect(ev).toBeTruthy()
  expect(ev?.detail?.ok).toBe(false)
  expect(ev?.detail?.missing).toContain('verification:ls dist')
  // 两次核验都发生（第一次失败 + 第二次通过——V1a 真实生效）
  expect(
    await page.evaluate(() =>
      (window as unknown as { __verifyCount2: () => number }).__verifyCount2(),
    ),
  ).toBeGreaterThanOrEqual(2)
})

// S5 推进保障场景（设计 §6 S5 + §8.1 B 331——结构化提议/证据算推进——StuckDetector 不打断；纯文本承诺仍 escalate）
test('S5-1：结构化提议算推进——确认执行后模型连续输出【执行方案】修正不被打断（StuckDetector 对齐）', async ({
  page,
}) => {
  await installMockBridge(page, {
    project: 'none',
    script: compose(
      mergedPlanProposeLines('做一个待办应用', ['/test/app.ts（核心）']),
      // 确认执行后：模型不调工具，连续两轮输出结构化提议（方案修正——S5 推进维度）
      [
        [
          chunk.content(
            '【执行方案】\n- /test/app.ts（核心）\n- /test/store.ts（状态）\n修正一下。',
          ),
          chunk.done(),
        ],
        [
          chunk.content(
            '【执行方案】\n- /test/app.ts（核心）\n- /test/store.ts（状态）\n- /test/api.ts（接口）\n再补一个。',
          ),
          chunk.done(),
        ],
      ],
    ),
  })
  await startFromScratch(page, '做个待办应用')
  await expectVisible(page.getByRole('button', { name: '确认执行' }), 10000)
  await page.getByRole('button', { name: '确认执行' }).click()
  // 第一轮结构化提议（无工具）→ 不 escalate（用户手动催下一轮——sendChat 驱动）
  await page.waitForTimeout(2000)
  await expect(page.locator('.nf-chat__list')).not.toContainText('没有产出改动')
  await sendChat(page, '继续')
  // 第二轮提议 → 仍不 escalate（proposed 推进——停滞计数重置）
  await page.waitForTimeout(3000)
  await expect(page.locator('.nf-chat__list')).not.toContainText('没有产出改动')
  await expect(page.locator('.nf-chat__list')).not.toContainText('连续几轮')
})

test('S5-2：纯文本承诺不算推进——确认执行后模型连续 2 轮「马上改」→ escalate（只说不做保留——坑 79）', async ({
  page,
}) => {
  await installMockBridge(page, {
    project: 'none',
    // escalate 走 silent send（消息不渲染到对话）——断言用 timeline stuck.escalated 打点
    extraInit: `
      const tlogs5 = []
      window.__tlogs5 = tlogs5
      bridge.timeline = { log: async (evt) => { tlogs5.push(evt) } }
    `,
    script: compose(
      mergedPlanProposeLines('做一个待办应用', ['/test/app.ts（核心）']),
      // 确认执行后：模型只输出纯文本承诺（无结构化提议/无工具）——「只说不做」
      [
        [chunk.content('我马上就去改，稍等一下。'), chunk.done()],
        [chunk.content('这就动手，别急。'), chunk.done()],
      ],
    ),
  })
  await startFromScratch(page, '做个待办应用')
  await expectVisible(page.getByRole('button', { name: '确认执行' }), 10000)
  await page.getByRole('button', { name: '确认执行' }).click()
  // 第一轮纯文本承诺 → 停滞计数累积（不 escalate——首轮 no-progress）
  await page.waitForTimeout(2000)
  await expect(page.locator('.nf-chat__list')).not.toContainText('没有产出改动')
  await sendChat(page, '继续')
  // 第二轮承诺 → escalate（连续 2 轮无推进——stuck.escalated 打点；silent send 不渲染对话文本）
  await expect
    .poll(
      async () =>
        (
          await page.evaluate(
            () => (window as unknown as { __tlogs5: Array<{ type: string }> }).__tlogs5,
          )
        ).filter((l) => l.type === 'stuck.escalated').length,
      { timeout: 10000 },
    )
    .toBe(1)
})

// S6 门控双维场景（设计 §6 S6 + 拍板 3——curl localhost 自动放行/外网 ask；main preApproval 同步放行）
// 2026-11-28 审计批次 15：stuck.needs_human 产线时序（此前只有注册 + L1 detectStuck 决策断言）。
// 阈值链（agentLoop detectStuck）：连续 2 轮无进展 → escalate #1（silent 自动续跑）→ 再 2 轮 → needs-human。
// 显式脚本轮次（与 S5-2 同型）：每轮纯文本承诺（无工具/无结构化提议）。
test('S7-3b：stuck.needs_human 时序——连续无进展 4 轮 → 2 次升级后转人工（打点载荷）', async ({
  page,
}) => {
  const promiseRound = (): StreamChunk[] => [chunk.content('这就动手，别急。'), chunk.done()]
  await installMockBridge(page, {
    project: 'none',
    extraInit: `
      const tlogsNH = []
      window.__tlogsNH = tlogsNH
      bridge.timeline = { log: async (evt) => { tlogsNH.push(evt) } }
    `,
    script: compose(mergedPlanProposeLines('做一个待办应用', ['/test/app.ts（核心）']), [
      promiseRound(),
      promiseRound(),
      promiseRound(),
      promiseRound(),
      promiseRound(),
      promiseRound(),
    ]),
  })
  const countType = async (type: string) =>
    (
      (await page.evaluate(
        () => (window as unknown as { __tlogsNH: Array<{ type: string }> }).__tlogsNH,
      )) ?? []
    ).filter((l) => l.type === type).length
  await startFromScratch(page, '做个待办应用')
  await expectVisible(page.getByRole('button', { name: '确认执行' }), 10000)
  await page.getByRole('button', { name: '确认执行' }).click()
  // R1 承诺 → 计数 1（不升级）
  await page.waitForTimeout(2000)
  expect(await countType('stuck.escalated')).toBe(0)
  // R2 → escalate #1（silent send 自动开 R3——须等 R3 收尾再发下一条，避免打断评估）
  await sendChat(page, '继续')
  await expect.poll(() => countType('stuck.escalated'), { timeout: 15000 }).toBe(1)
  await page.waitForTimeout(3000) // R3 承诺跑完（计数回 1）
  // R4 → escalations 累计到上限 2 → needs-human（直接转用户，不再发 escalate）
  await sendChat(page, '继续')
  await expect.poll(() => countType('stuck.needs_human'), { timeout: 15000 }).toBe(1)
  expect(await countType('stuck.escalated')).toBe(1)
  // 载荷：message 为转人工文案（状态栏非侵入提示来源）
  const nh =
    (await page.evaluate(
      () =>
        (
          window as unknown as {
            __tlogsNH: Array<{ type: string; detail?: Record<string, unknown> }>
          }
        ).__tlogsNH,
    )) ?? []
  const event = nh.find((l) => l.type === 'stuck.needs_human')
  expect(typeof event?.detail?.message).toBe('string')
  expect(String(event?.detail?.message)).toContain('卡住了')
})
test('S6-1：curl localhost GET 自动放行（拍板 3——main preApproval 同步——无授权卡）', async ({
  page,
}) => {
  await installMockBridge(page, {
    project: 'none',
    script: compose(mergedPlanProposeLines('做一个待办应用', ['/test/app.ts（核心）']), [
      [toolCall.bash('curl -s http://localhost:5188/'), chunk.done()],
    ]),
  })
  await startFromScratch(page, '做个待办应用')
  await expectVisible(page.getByRole('button', { name: '确认执行' }), 10000)
  await page.getByRole('button', { name: '确认执行' }).click()
  // curl localhost（network-read + localhost）→ 自动放行（bash done 无授权卡；
  // V1.5 S3：proposeGoal/proposePlan 亦为 done 卡——用 bash 工具卡精确定位）
  await expect(
    page.locator('.nf-toolcall--done').filter({ hasText: '执行 curl -s http://localhost:5188/' }),
  ).toHaveCount(1, { timeout: 10000 })
  await expect(page.locator('.nf-toolcall--need-approval')).toHaveCount(0)
})

test('S6-2：外网 curl GET → ask 弹授权卡（拍板 3——安全默认——需用户批准）', async ({ page }) => {
  await installMockBridge(page, {
    project: 'none',
    // main preApproval 模拟（L1 tools.test.ts 已锁 isReadOnlyBash 外网 false——此处 UI 层验证 ask 路径）
    executeResults: {
      bash: {
        ok: false,
        needApproval: true,
        error: '「bash」需要授权（L3）——approved=true 后执行',
      },
    },
    script: compose(mergedPlanProposeLines('做一个待办应用', ['/test/app.ts（核心）']), [
      [toolCall.bash('curl -s https://example.com'), chunk.done()],
    ]),
  })
  await startFromScratch(page, '做个待办应用')
  await expectVisible(page.getByRole('button', { name: '确认执行' }), 10000)
  await page.getByRole('button', { name: '确认执行' }).click()
  // 外网 curl（network-read 非 localhost）→ ask（need-approval 授权卡——安全默认）
  await expect(page.locator('.nf-toolcall--need-approval')).toHaveCount(1, { timeout: 10000 })
})

// S7（A0 审校 P1-5 接入——设计 §3.4 C2）：pending 期用户自由文本 = 隐式拒绝当前决策点
test('S7-1：方案卡待确认时用户直接打字 → 卡消失 + 模型收到新意图（隐式 reject——C2）', async ({
  page,
}) => {
  const h = await installMockBridge(page, {
    project: 'none',
    // 模型重提议延迟（默认 50ms 太快——新方案卡几乎与旧卡消失同时到位）
    streamDelay: 300,
    capture: { sentMsgs: true },
    // 捕获领域事件（transition diff 派生 → tlog）——隐式拒绝的确定性证据
    extraInit: `
      window.__nfS71Tlog = [];
      bridge.timeline = { log: async (e) => { if (e) window.__nfS71Tlog.push(e) } };
    `,
    script: compose(
      goalConfirm('做一个待办应用'),
      // 方案确认前用户打字（pending='plan' 期间）→ 隐式 reject → 模型重提议方案
      planPropose(['/test/app.ts（核心）']),
      planPropose(['/test/store.ts（状态）']),
    ),
  })
  await startFromScratch(page, '做个待办应用')
  // 方案卡出现（pending='plan'）
  await expectVisible(page.getByRole('button', { name: '确认执行' }), 10000)
  // pending 期用户直接打字（不点按钮）——隐式 reject（C2——direction + 新意图文本）
  await sendChat(page, '换个思路，做桌面版')
  // 2026-11-30（flake 修复）：原断言是 `确认执行` toHaveCount(0)——但旧卡消失到新卡重现的
  // 窗口实测仅 ~300ms（高精度采样：294/305/314ms），而 Playwright 轮询间隔与之同量级，
  // Mac 首跑即因错过窗口而红（10s 内 24 次轮询每次都看到卡——不是卡死，是窗口太窄）。
  // 改为断言**领域事件的确定性终态**，不再赌暂态窗口：
  //   ① decision.resolved(point=plan, action=reject) 且 reason 带用户新意图文本；
  //   ② 模型下一次请求确实收到了这条新意图（sentMessages 末条用户消息）。
  await expect
    .poll(
      async () => {
        const evts =
          (await h.readCapture<Array<{ type: string; detail: Record<string, unknown> }>>(
            '__nfS71Tlog',
          )) ?? []
        const rej = evts.find((e) => e.type === 'decision.resolved' && e.detail.point === 'plan')
        return rej?.detail.action ?? null
      },
      { timeout: 10000 },
    )
    .toBe('reject')
  const evts =
    (await h.readCapture<Array<{ type: string; detail: Record<string, unknown> }>>(
      '__nfS71Tlog',
    )) ?? []
  const rej = evts.find((e) => e.type === 'decision.resolved' && e.detail.point === 'plan')!
  expect((rej.detail.reason as { kind?: string }).kind).toBe('direction')
  expect((rej.detail.reason as { text?: string }).text).toBe('换个思路，做桌面版')
  // 模型收到新意图（下一轮 streamChat 的末条用户消息即用户打的字——不是「确认，按方案执行」）
  await expect
    .poll(
      async () => {
        const sent = (await h.sentMessages()) ?? []
        const users = sent.filter((m) => m.role === 'user')
        return users.at(-1)?.content ?? null
      },
      { timeout: 15000 },
    )
    .toBe('换个思路，做桌面版')
  // 模型下一轮重提议（chat4 消费第二个 planPropose）→ 方案卡重现（终态，确定性）
  await expectVisible(page.getByRole('button', { name: '确认执行' }), 15000)
  await expectText(page.locator('.nf-chat__list'), '/test/store.ts（状态）', 5000)
})

// S7（C2 完善——e2e-0to1 场景 B 暴露）：pending 期确认文本 → 自动确认（等价点按钮）
test('S7-2：方案卡待确认时用户打字「行，按这个方案来」→ 自动确认（不弹拒绝——确认文本分流）', async ({
  page,
}) => {
  await installMockBridge(page, {
    project: 'none',
    script: compose(
      mergedPlanProposeLines('做一个待办应用', ['/test/app.ts（核心）']),
      // 自动确认后模型继续（写文件——清单内放行）
      [[toolCall.write('/test/app.ts', 'x'), chunk.done()]],
    ),
  })
  await startFromScratch(page, '做个待办应用')
  await expectVisible(page.getByRole('button', { name: '确认执行' }), 10000)
  // 确认文本（非按钮）——自动确认方案（等价点「确认执行」）
  await sendChat(page, '行，按这个方案来，你写吧')
  // 方案自动确认 → 模型继续写（清单内放行——write done；proposeGoal/proposePlan 亦为 done 卡——
  // V1.5 S3 工具化：工具调用渲染为工具卡——用 write 工具卡精确定位）
  await expect(
    page.locator('.nf-toolcall--done').filter({ hasText: '写入 /test/app.ts' }),
  ).toHaveCount(1, { timeout: 10000 })
  await expect(page.locator('.nf-toolcall--need-approval')).toHaveCount(0)
})

test('S7-3：授权卡待批时用户打字「批准」→ 自动批准（approval 文本批准——明确批准词）', async ({
  page,
}) => {
  await installMockBridge(page, {
    project: 'none',
    // bash 需授权（approval 卡）
    executeResults: {
      bash: {
        ok: false,
        needApproval: true,
        error: '「bash」需要授权（L3）——approved=true 后执行',
      },
    },
    script: compose(mergedPlanProposeLines('做一个待办应用', ['/test/app.ts（核心）']), [
      [toolCall.bash('npm install three'), chunk.done()],
    ]),
  })
  await startFromScratch(page, '做个待办应用')
  await expectVisible(page.getByRole('button', { name: '确认执行' }), 10000)
  await page.getByRole('button', { name: '确认执行' }).click()
  // bash 授权卡出现
  await expect(page.locator('.nf-toolcall--need-approval')).toHaveCount(1, { timeout: 10000 })
  // 用户打字「批准」→ 自动批准（approval 文本确认）
  await sendChat(page, '批准')
  await expect(page.locator('.nf-toolcall--need-approval')).toHaveCount(0, { timeout: 10000 })
})

// 2026-11-24 审计：文本/批量批准不得把高危调用混进「全部」——多待批时只批低危文件，bash 留卡
test('S7-4：多待批（edit+bash）时打字「批准」→ 只批低危 edit，bash 授权卡保留', async ({
  page,
}) => {
  await installMockBridge(page, {
    project: 'none',
    approval: 'all',
    script: compose(
      mergedPlanProposeLines('做一个待办应用', ['/test/a.ts（核心）', '/test/b.ts（状态）']),
      [[toolCall.edit('/test/b.ts', 'a', 'b'), toolCall.bash('npm install three'), chunk.done()]],
    ),
  })
  await startFromScratch(page, '做个待办应用')
  await expectVisible(page.getByRole('button', { name: '确认执行' }), 10000)
  await page.getByRole('button', { name: '确认执行' }).click()
  // 两个授权卡（edit + bash）
  await expect(page.locator('.nf-toolcall--need-approval')).toHaveCount(2, { timeout: 10000 })
  await sendChat(page, '批准')
  // 低危 edit 被文本批准；bash 高危仍在待授权（必须逐项点卡）
  await expect(page.locator('.nf-toolcall--need-approval')).toHaveCount(1, { timeout: 10000 })
  await expect(page.locator('.nf-toolcall--need-approval .nf-toolcall__name')).toContainText('bash')
})

// D3（ADR-005）：PlannedFiles 权威下沉 main——恢复接线（load）+ 批准链（add）+ 任务边界重置（reset）
// 恢复窗口语义（ADR-005）：目标确认 = 任务边界（领域层清清单——铁律）——恢复价值窗口 = 未确认新目标前
// （刷新/重开同一会话）+ main 门控跨重启一致（syncPlanApprovedFromStore——L1 tools 门控测试承载）
test('D3-1：启动恢复接线——挂载时 planned-files:load 被调（main 权威→镜像）+ 主流程正常', async ({
  page,
}) => {
  await installMockBridge(page, {
    project: 'none',
    // main plannedFilesStore 持久化状态（模拟上次会话的文件清单——跨重启保留；批准态由
    // 目标确认=任务边界复位——D3-1 验证「恢复清单 → 重新批准链」；V1.5 S3 工具化后 approve-files
    // 在 planConfirmed 且未批准时弹批准卡）
    plannedFiles: { files: ['/test/app.ts'], approved: false },
    // load/add 调用捕获（逃生舱——同作用域包装）
    extraInit: `
      window.__nfPlannedLoadCalls = 0
      window.__nfPlannedAddCalls = 0
      window.__nfPlannedAddArgs = []
      const origLoad = bridge.plannedFiles.load
      const origAdd = bridge.plannedFiles.add
      bridge.plannedFiles.load = async () => { window.__nfPlannedLoadCalls++; return origLoad() }
      bridge.plannedFiles.add = async (files) => { window.__nfPlannedAddCalls++; window.__nfPlannedAddArgs.push(files); return origAdd(files) }
    `,
    script: compose(
      goalConfirm('做一个待办应用'),
      planProposeWithApproval([{ path: '/test/app.ts', reason: '核心' }]),
      [[toolCall.write('/test/app.ts'), chunk.done()]],
    ),
  })
  await startFromScratch(page, '做个待办应用')
  // 主流程正常（目标确认 = 任务边界——恢复清单被领域层清空是正确语义；重新批准走 IPC）
  await expectVisible(page.getByRole('button', { name: '确认执行' }), 10000)
  await page.getByRole('button', { name: '确认执行' }).click()
  // 批准链走 IPC：planned-files:add 被调（main 权威同步——与 grantPlan 同清单）
  await expectVisible(page.getByRole('button', { name: '批准这批文件' }), 10000)
  await page.getByRole('button', { name: '批准这批文件' }).click()
  // 批准后：approve-files 卡结果更新为「已批准」（批准链走完——清单内放行语义由 S3-1 等覆盖；
  // V1.5 S3 工具化后 approve-files 的 write 续聊轮次敏感——此处只断言批准链本身）
  await expectText(page.locator('.nf-chat__list'), '已批准 1 个文件', 10000)
  await expect(page.locator('.nf-toolcall--need-approval')).toHaveCount(0)
  // 恢复接线 + 批准链走 IPC：load 挂载时被调（main 权威→镜像——StrictMode 双挂载 ≥1）；
  // ADR-015：方案确认走独立 planned-files:sync-plan（不触发 add）；add 恰好一次（批准按钮单点）
  const counts = await page.evaluate(() => ({
    load: (window as unknown as { __nfPlannedLoadCalls?: number }).__nfPlannedLoadCalls ?? 0,
    add: (window as unknown as { __nfPlannedAddCalls?: number }).__nfPlannedAddCalls ?? 0,
  }))
  expect(counts.load).toBeGreaterThanOrEqual(1)
  expect(counts.add).toBe(1)
})

// P3b（ADR-024）：任务边界迁移到方案确认——首次合并卡确认（isNewTask）走原子
// planned-files:reset-task-plan（清单替换 + 信任重置一体），不再经 renderer 的 goalSeq→clearTrust 链。
test('D3-2：任务边界重置——新任务方案确认 → resetTaskPlan 同步 main（批准事实不跨任务）', async ({
  page,
}) => {
  await installMockBridge(page, {
    project: 'none',
    // P3b：resetTaskPlan 调用捕获（mockBridge 记录 __nfPlannedCalls——P3a 已建）
    script: compose(mergedPlanProposeLines('做一个待办应用', ['/test/app.ts（核心）'])),
  })
  await startFromScratch(page, '做个待办应用')
  await expectVisible(page.getByRole('button', { name: '确认执行' }), 10000)
  await page.getByRole('button', { name: '确认执行' }).click()
  // 首次确认 = 新任务边界 → resetTaskPlan（原子通道：清单替换+批准复位+信任重置）
  await expect
    .poll(
      async () =>
        (
          (await page.evaluate(
            () =>
              (window as unknown as { __nfPlannedCalls?: Array<{ op: string }> }).__nfPlannedCalls,
          )) ?? []
        ).filter((c) => c.op === 'resetTaskPlan').length,
      { timeout: 10000 },
    )
    .toBeGreaterThanOrEqual(1)
})

// P3b（ADR-024）：换目标 = 带新 goal 的合并方案卡。pending 期用户打字换目标 → 隐式 reject 旧方案；
// 模型重提议的新方案 goal 不同 → planConfirmIsNewTask 判真 → 确认时走任务边界（信任/清单重置）。
test('#7-1：方案卡待确认时换目标 → 隐式 reject → 新目标合并卡 → 确认即新任务边界', async ({
  page,
}) => {
  await installMockBridge(page, {
    project: 'none',
    // streamDelay 拉长（同 S7-1）：方案卡先稳定完成、pending='plan' 就位后 sendChat——
    // 否则发消息时方案卡流式未完成 → 排队 → pending 未清 → chat3 到达时 pending 非 none → 不置卡
    streamDelay: 300,
    script: compose(
      mergedPlanProposeLines('做一个待办应用', ['/test/app.ts（核心）']),
      // 用户换目标后模型重提议新方案（goal 变化——做计算器）
      mergedPlanProposeLines('做一个计算器', ['/test/calc.ts（核心）']),
    ),
  })
  await startFromScratch(page, '做个待办应用')
  await expectVisible(page.getByRole('button', { name: '确认执行' }), 10000)
  // 方案卡待确认时用户打字换目标 → 隐式 reject 旧方案（C2——新意图）→ 模型重提议新目标方案
  await sendChat(page, '换个目标，做计算器')
  // 新方案卡（goal 文本=做计算器——与旧目标不同）
  await expectVisible(page.getByRole('button', { name: '确认执行' }), 15000)
  await expectText(page.locator('.nf-confirmcard'), '做一个计算器', 8000)
  // 确认 → 目标不同 → 任务边界（resetTaskPlan 原子通道触发——信任/清单重置）
  await page.getByRole('button', { name: '确认执行' }).click()
  await expect
    .poll(
      async () =>
        (
          (await page.evaluate(
            () =>
              (window as unknown as { __nfPlannedCalls?: Array<{ op: string }> }).__nfPlannedCalls,
          )) ?? []
        ).filter((c) => c.op === 'resetTaskPlan').length,
      { timeout: 10000 },
    )
    .toBeGreaterThanOrEqual(1)
  await expectText(page.locator('.nf-statusbar'), '就绪', 8000)
})

// P3b（ADR-024）：目标卡退场——任何流程下都只有一张合并方案卡，绝无目标卡
test('#7-2：P3b 单卡不变量——合并方案卡在场时目标卡恒不可见', async ({ page }) => {
  await installMockBridge(page, {
    project: 'none',
    script: compose(mergedPlanProposeLines('做一个待办应用', ['/test/app.ts（核心）'])),
    streamDelay: 300, // 拉长窗口——断言「不弹卡」需要足够检测间隔
  })
  await startFromScratch(page, '做个待办应用')
  await expectVisible(page.getByRole('button', { name: '确认执行' }), 10000)
  // 合并卡在场（.nf-confirmcard 恰好一张），无目标卡按钮
  await expect(page.locator('.nf-confirmcard')).toHaveCount(1)
  await expect(page.getByRole('button', { name: '确认目标' })).toHaveCount(0)
})

// V1.5 S2 A-017：同轮并存挂起（Spike-4 实证「同响应混合协议+普通工具」——deer-flow 兄弟调用丢弃语义）
// 协议工具与普通工具同轮到达：协议工具置 pending（弹确认卡等用户决策）→ 兄弟普通工具**挂起**
// （不执行、无授权卡——done + 引导文本「等确认后重试」）；确认后下一轮模型自然重试。
// P3b（ADR-024）：合并卡同轮 + read 兄弟工具——propose_plan 置 pending:plan → read 挂起
test('A-017-1：propose_plan 与 read 同轮并存 → read 挂起不执行（无授权卡 + 结果引导重试）', async ({
  page,
}) => {
  await installMockBridge(page, {
    project: 'none',
    // 逃生舱：read execute 调用计数——断言 read 确实未执行（挂起=跳过副作用）
    extraInit: `
      let readExec = 0
      window.__readExec = () => readExec
      const origExec = bridge.tools.execute
      bridge.tools.execute = async (name, args, opts) => {
        if (name === 'read') readExec++
        return origExec(name, args, opts)
      }
    `,
    script: compose([
      // 同轮：propose_plan（合并卡——首任务即可）+ read（Spike-4 实证形态「先看文件再给方案」）
      [
        toolCall.proposePlan('单文件落地首页', [{ path: '/test/app.ts', reason: '核心' }], {
          goal: '做一个待办应用',
          assumptions: ['单用户本地使用'],
        }),
        toolCall.read('/test/app.ts'),
        chunk.done(),
      ],
    ]),
  })
  await startFromScratch(page, '做个待办应用')
  // 协议工具置 pending → 合并方案卡弹出（goal 标题在卡内）
  await expectVisible(page.getByRole('button', { name: '确认执行' }), 10000)
  await expectText(page.locator('.nf-confirmcard'), '做一个待办应用', 5000)
  // 兄弟 read 挂起：不执行（无授权卡）——read 调用计数 0
  await expect(page.locator('.nf-toolcall--need-approval')).toHaveCount(0)
  await expect(
    await page.evaluate(() => (window as unknown as { __readExec: () => number }).__readExec()),
  ).toBe(0)
  // read 卡可见（done 状态——挂起结果文本引导模型等确认后重试）
  await expectText(page.locator('.nf-chat__list'), 'read 挂起', 5000)
  // 确认执行 → 卡消失（决策点走完——挂起不残留）
  await page.getByRole('button', { name: '确认执行' }).click()
  await expect(page.getByRole('button', { name: '确认执行' })).toHaveCount(0, { timeout: 10000 })
})

test('A-017-2：plan 协议工具与 write 同轮并存 → write 挂起（副作用工具同受挂起——不做白做）', async ({
  page,
}) => {
  await installMockBridge(page, {
    project: 'none',
    extraInit: `
      let writeExec = 0
      window.__writeExec = () => writeExec
      const origExec = bridge.tools.execute
      bridge.tools.execute = async (name, args, opts) => {
        if (name === 'write') writeExec++
        return origExec(name, args, opts)
      }
    `,
    script: compose(goalConfirm('做一个待办应用'), [
      // 同轮：propose_plan + write（goal 已确认——协议工具合法 pending:plan；write 是兄弟副作用）
      [
        toolCall.proposePlan('单文件落地首页', [{ path: '/test/app.ts', reason: '核心' }]),
        toolCall.write('/test/app.ts', 'x'),
        chunk.done(),
      ],
    ]),
  })
  await startFromScratch(page, '做个待办应用')
  // 协议工具置 pending → 方案卡弹出（三要素渲染）
  await expectVisible(page.getByRole('button', { name: '确认执行' }), 10000)
  await expectText(page.locator('.nf-confirmcard'), '/test/app.ts（核心）', 5000)
  // 兄弟 write 挂起：不执行（write 调用计数 0 + 无授权卡）
  await expect(
    await page.evaluate(() => (window as unknown as { __writeExec: () => number }).__writeExec()),
  ).toBe(0)
  await expect(page.locator('.nf-toolcall--need-approval')).toHaveCount(0)
  await expectText(page.locator('.nf-chat__list'), 'write 挂起', 5000)
  // 确认执行 → 挂起不残留
  await page.getByRole('button', { name: '确认执行' }).click()
  await expect(page.getByRole('button', { name: '确认执行' })).toHaveCount(0, { timeout: 10000 })
})

// P3b（ADR-024）：乱序拒绝改由「同轮 report_completion 置 resolution 后 propose_plan 被拒」承载
// （完成对账期间不得换卡）。兄弟普通工具按 A-017-1 挂起语义（pending 分支同置位）。
test('A-017-3：同轮 report_completion + propose_plan → 换卡被拒（pending=resolution），read 兄弟挂起', async ({
  page,
}) => {
  await installMockBridge(page, {
    project: 'none',
    extraInit: `
      let readExec = 0
      window.__readExec = () => readExec
      const origExec = bridge.tools.execute
      bridge.tools.execute = async (name, args, opts) => {
        if (name === 'read') readExec++
        return origExec(name, args, opts)
      }
    `,
    script: compose(
      mergedPlanProposeLines('做一个待办应用', ['/test/app.ts（核心）']),
      [[toolCall.write('/test/app.ts', 'x'), chunk.done()]],
      // 同轮：report_completion（置 resolution pending）+ propose_plan（乱序换卡）+ read（兄弟普通工具）
      [
        [
          toolCall.reportCompletion('完成', [{ command: 'ls dist', passed: true }], []),
          toolCall.proposePlan('换方案', [{ path: '/test/other.ts', reason: '其他' }], {
            goal: '换目标',
          }),
          toolCall.read('/test/app.ts'),
          chunk.done(),
        ],
      ],
    ),
  })
  await startFromScratch(page, '做个待办应用')
  await expectVisible(page.getByRole('button', { name: '确认执行' }), 10000)
  await page.getByRole('button', { name: '确认执行' }).click()
  // 完成声明置 resolution pending → 已解决卡
  await expectVisible(page.getByRole('button', { name: '已解决' }), 15000)
  // 乱序 propose_plan 被拒（拒绝文本回灌——卡仍是已解决，不是方案卡）
  await expectText(page.locator('.nf-chat__list'), '当前正在等待用户确认完成声明', 8000)
  await expect(page.getByRole('button', { name: '确认执行' })).toHaveCount(0)
  // 兄弟 read 挂起（pending 分支同置位——不执行）
  await expect(
    await page.evaluate(() => (window as unknown as { __readExec: () => number }).__readExec()),
  ).toBe(0)
  await expect(page.locator('.nf-toolcall--need-approval')).toHaveCount(0)
})

// V1.5 S2 Task 2.1：派生路径枚举断言（stage-spec r2 S2 DoD——工具路径 ↔ 文本路径字段级相等）
// 可执行判定（取代「行为一致」模糊表述）：goal 卡 statement/assumptions、plan 卡三要素
// （files/summary/assumptions）、resolution 卡 evidence+pendingQuestions——每条断言
// 「工具路径产出的 decisionContent 与文本路径字段级相等」（卡渲染组件零改动——同 decisionContent 派生）。
// 双通道并存断言：同一会话文本标记与工具调用先后出现 → 状态机无冲突（deriveDecisionPoint 现有优先级语义）。
test('V1.5-S2-1（P3b）：文本【目标确认】降级引导 → 模型改用 propose_plan → 合并卡字段完整', async ({
  page,
}) => {
  // 降级路径：文本标记不产卡 → 引导 propose_plan → 合并卡渲染 goal + 方案三要素
  await installMockBridge(page, {
    project: 'none',
    script: compose(
      [
        [
          chunk.content(
            '好的。【目标确认：做一个待办清单应用】\n关键假设：\n- 用 React 实现\n- 数据存 localStorage',
          ),
          chunk.done(),
        ],
      ],
      [
        [
          toolCall.proposePlan('单文件落地', [{ path: 'app.ts', reason: '入口' }], {
            goal: '做一个待办清单应用',
            assumptions: ['用 React 实现', '数据存 localStorage'],
          }),
          chunk.done(),
        ],
      ],
    ),
  })
  await startFromScratch(page, '做个待办应用')
  // 降级引导 → 第二轮工具产合并卡
  await expectVisible(page.getByRole('button', { name: '确认执行' }), 15000)
  await expectText(page.locator('.nf-confirmcard'), '做一个待办清单应用', 5000)
  await expectText(page.locator('.nf-confirmcard'), '用 React 实现', 5000)
  await expectText(page.locator('.nf-confirmcard'), '数据存 localStorage', 5000)
})

test('V1.5-S2-1b（P3b）：合并卡 goal 字段渲染——goal 文本 + assumptions 直接入卡', async ({
  page,
}) => {
  // 工具路径：propose_plan（goal + assumptions）→ 合并卡顶部渲染 goal、假设区渲染逐条来源
  await installMockBridge(page, {
    project: 'none',
    script: compose([
      [
        toolCall.proposePlan('单文件落地', [{ path: 'app.ts', reason: '入口' }], {
          goal: '做一个待办清单应用',
          assumptions: ['用 React 实现', '数据存 localStorage'],
        }),
        chunk.done(),
      ],
    ]),
  })
  await startFromScratch(page, '做个待办应用')
  await expectVisible(page.getByRole('button', { name: '确认执行' }), 10000)
  // 字段级相等：与文本降级路径（V1.5-S2-1）渲染完全一致（goal + assumptions 同内容）
  await expectText(page.locator('.nf-confirmcard'), '做一个待办清单应用', 5000)
  await expectText(page.locator('.nf-confirmcard'), '用 React 实现', 5000)
  await expectText(page.locator('.nf-confirmcard'), '数据存 localStorage', 5000)
})

test('V1.5-S2-2：plan 卡字段级相等——工具 propose_plan（files/summary/assumptions/verificationPlan 三要素）', async ({
  page,
}) => {
  // 工具路径：propose_plan 调用（文件清单/关键假设/验证计划 → args）→ plan 卡三要素
  // （S3 后文本【执行方案】走降级引导——三要素断言以工具路径为准，与 S3-1 同源）
  await installMockBridge(page, {
    project: 'none',
    script: compose(goalConfirm('做一个待办清单应用'), [
      [
        toolCall.proposePlan(
          '待办清单应用',
          [
            { path: 'src/App.tsx', reason: '核心组件' },
            { path: 'src/store.ts', reason: '状态管理' },
          ],
          {
            assumptions: ['使用 React 19', '不引入新依赖'],
            verification_plan: ['npx tsc --noEmit', 'npx vitest run'],
          },
        ),
        chunk.done(),
      ],
    ]),
  })
  await startFromScratch(page, '做个待办应用')
  await expectVisible(page.getByRole('button', { name: '确认执行' }), 10000)
  await expectText(page.locator('.nf-confirmcard'), 'src/App.tsx（核心组件）', 5000)
  await expectText(page.locator('.nf-confirmcard'), 'src/store.ts（状态管理）', 5000)
  await expectText(page.locator('.nf-confirmcard'), '使用 React 19', 5000)
  await expectText(page.locator('.nf-confirmcard'), '不引入新依赖', 5000)
  await expectText(page.locator('.nf-confirmcard'), 'npx tsc --noEmit', 5000)
  await expectText(page.locator('.nf-confirmcard'), 'npx vitest run', 5000)
})

test('V1.5-S2-2b：plan 卡字段级相等——工具 propose_plan 路径渲染三要素与文本路径一致', async ({
  page,
}) => {
  // 工具路径：propose_plan 调用（summary + files[{path,reason}] + assumptions + verification_plan）
  await installMockBridge(page, {
    project: 'none',
    script: compose(goalConfirm('做一个待办清单应用'), [
      [
        toolCall.proposePlan(
          '做一个待办清单应用',
          [
            { path: 'src/App.tsx', reason: '核心组件' },
            { path: 'src/store.ts', reason: '状态管理' },
          ],
          {
            assumptions: ['使用 React 19', '不引入新依赖'],
            verification_plan: ['npx tsc --noEmit', 'npx vitest run'],
          },
        ),
        chunk.done(),
      ],
    ]),
  })
  await startFromScratch(page, '做个待办应用')
  await expectVisible(page.getByRole('button', { name: '确认执行' }), 10000)
  // 字段级相等：与文本路径（V1.5-S2-2）渲染完全一致（files/summary/assumptions/verificationPlan）
  await expectText(page.locator('.nf-confirmcard'), 'src/App.tsx（核心组件）', 5000)
  await expectText(page.locator('.nf-confirmcard'), 'src/store.ts（状态管理）', 5000)
  await expectText(page.locator('.nf-confirmcard'), '使用 React 19', 5000)
  await expectText(page.locator('.nf-confirmcard'), '不引入新依赖', 5000)
  await expectText(page.locator('.nf-confirmcard'), 'npx tsc --noEmit', 5000)
  await expectText(page.locator('.nf-confirmcard'), 'npx vitest run', 5000)
})

// V1.5 S2 Task 2.1：resolution 卡（工具路径唯一——V1.5 S3 起文本【已达成】走 text_fallback 降级不再产卡；
// 原「文本 vs 工具字段级相等」双通道断言随文本路径退役——此处收敛为工具路径单测：
// verification 经 verifyThenResolve 同一消费路径（字段映射 command/output/passed → 对账）——
// 「已解决卡出现」即证据门通过；pendingQuestions（遗留——ADR-008 用户知情项）直接渲染断言）
test('V1.5-S2-3：resolution 卡渲染——工具 report_completion 路径（verification 通过 + pendingQuestions 呈现）', async ({
  page,
}) => {
  const h = await installMockBridge(page, {
    project: 'none',
    extraInit: `
      window.__nfCompletionTlog = [];
      bridge.timeline = { log: async (e) => {
        if (e && e.type === 'proposal.completion') window.__nfCompletionTlog.push(e);
      } };
    `,
    script: compose(
      mergedPlanProposeLines('完成待办应用', ['/test/app.ts（核心）']),
      [[toolCall.write('/test/app.ts', 'x'), chunk.done()]],
      [
        [
          toolCall.reportCompletion(
            '完成待办应用',
            [{ command: 'ls dist', output: 'app.js index.html', passed: true }],
            ['移动端样式未验证'],
          ),
          chunk.done(),
        ],
      ],
    ),
  })
  await startFromScratch(page, '做个待办应用')
  await expectVisible(page.getByRole('button', { name: '确认执行' }), 10000)
  await page.getByRole('button', { name: '确认执行' }).click()
  // 已解决卡出现（工具路径——verification 映射 evidence.verification → verifyThenResolve 通过）
  await expectVisible(page.getByRole('button', { name: '已解决' }), 15000)
  // pendingQuestions 直接渲染断言（遗留问题——解决卡知情项；decisionContent 快照同源）
  await expectText(page.locator('.nf-confirmcard'), '移动端样式未验证', 5000)
  // 2026-11-25 事件语义补课（批次 13）：proposal.completion 产线载荷——summary 原文 +
  // verification/pendingQuestions 数组长度（计数口径可诊断证据门）
  const evts =
    (await h.readCapture<Array<{ detail?: Record<string, unknown> }>>('__nfCompletionTlog')) ?? []
  expect(evts).toHaveLength(1)
  expect(evts[0]?.detail).toEqual({
    ok: true,
    summary: '完成待办应用',
    verification: 1,
    pendingQuestions: 1,
  })
})

test('V1.5-S2-4：双通道并存——工具 goal + 工具 plan 依次出现 → 状态机无冲突（deriveDecisionPoint 优先级）', async ({
  page,
}) => {
  // 同会话工具提议先后出现：第一轮 propose_goal 置 goal 卡（pending:goal）；
  // 用户确认后第二轮 propose_plan 置 plan 卡——决策点依次推进，无冲突
  // （S3 后文本标记为降级通道——双通道并存的产卡通道是工具；文本降级见 V1.5-S3-1/S2-4b）
  await installMockBridge(page, {
    project: 'none',
    script: compose(
      // 工具通道：goal 提议
      [[toolCall.proposeGoal('做一个待办应用'), chunk.done()]],
      // 工具通道：plan 提议（goal 已确认——propose_plan 合法）
      [
        [
          toolCall.proposePlan('单文件落地', [{ path: '/test/app.ts', reason: '核心' }]),
          chunk.done(),
        ],
      ],
    ),
  })
  await startFromScratch(page, '做个待办应用')
  // 工具通道 goal 卡 → 确认
  // 工具通道 plan 卡（并存——状态机无冲突，deriveDecisionPoint 优先级语义）
  await expectVisible(page.getByRole('button', { name: '确认执行' }), 10000)
  await expectText(page.locator('.nf-confirmcard'), '/test/app.ts（核心）', 5000)
  // 无残留冲突卡（目标卡已走完——不重复弹）
  await expect(page.getByRole('button', { name: '确认目标' })).toHaveCount(0)
  await page.getByRole('button', { name: '确认执行' }).click()
  await expect(page.getByRole('button', { name: '确认执行' })).toHaveCount(0, { timeout: 10000 })
})

test('V1.5-S2-4b：双通道并存（降级对照）——文本 goal 降级引导 → 工具 plan → 状态机无冲突', async ({
  page,
}) => {
  // 第一轮文本【目标确认】→ 降级引导 → 第二轮工具 propose_goal 产卡；确认后第三轮工具 propose_plan
  // ——降级通道与工具通道共存，状态机无冲突（deriveDecisionPoint 单决策点互斥）
  await installMockBridge(page, {
    project: 'none',
    script: compose(
      // 降级通道：文本 goal 标记（不产卡——触发引导）
      [[chunk.content('好的。【目标确认：做一个待办应用】'), chunk.done()]],
      // 工具通道：goal 提议（引导后模型改道）
      [[toolCall.proposeGoal('做一个待办应用'), chunk.done()]],
      // 工具通道：plan 提议（goal 已确认）
      [
        [
          toolCall.proposePlan('单文件落地', [{ path: '/test/app.ts', reason: '核心' }]),
          chunk.done(),
        ],
      ],
    ),
  })
  await startFromScratch(page, '做个待办应用')
  // 降级引导 → 第二轮工具 goal 卡
  // 工具 plan 卡（降级通道已改道——状态机无冲突）
  await expectVisible(page.getByRole('button', { name: '确认执行' }), 10000)
  await expectText(page.locator('.nf-confirmcard'), '/test/app.ts（核心）', 5000)
  await page.getByRole('button', { name: '确认执行' }).click()
  await expect(page.getByRole('button', { name: '确认执行' })).toHaveCount(0, { timeout: 10000 })
})

// P3b（ADR-024）：pending 冻结——合并卡置 pending:plan 后状态机冻结，确认后解除。
test('V1.5-S2-5（P3b）：merge 卡 pending:plan 冻结——模型停轮（不自动续聊）→ 确认后恢复', async ({
  page,
}) => {
  await installMockBridge(page, {
    project: 'none',
    capture: { chatCount: true },
    script: compose(
      // 首个工具轮即合并卡提议 → pending:plan（冻结开始）
      [
        [
          toolCall.proposePlan('单文件落地', [{ path: 'app.ts', reason: '入口' }], {
            goal: '做一个待办应用',
          }),
          chunk.done(),
        ],
      ],
    ),
  })
  await startFromScratch(page, '做个待办应用')
  await expectVisible(page.getByRole('button', { name: '确认执行' }), 10000)
  // 冻结：pending 置位后模型不自动续聊（chatCount 停在 1）
  await page.waitForTimeout(1200)
  expect(
    await page.evaluate(() => (window as unknown as { __nfChatCount: number }).__nfChatCount),
  ).toBe(1)
  // 确认 → 冻结解除（卡消失——决策点走完）
  await page.getByRole('button', { name: '确认执行' }).click()
  await expect(page.getByRole('button', { name: '确认执行' })).toHaveCount(0, { timeout: 10000 })
})

// V1.5 S3：文本标记降级专项（stage-spec r2 S3 DoD——标记命中不直接产卡 → text_fallback 打点
// + 合成引导 → maybeContinue/forceTool 推动一轮改道——模型改用工具）
test('V1.5-S3-1（P3b）：文本【目标确认】降级 → 不弹卡 + text_fallback + 引导改用 propose_plan', async ({
  page,
}) => {
  await installMockBridge(page, {
    project: 'none',
    capture: { chatCount: true },
    extraInit: `
      const tlogs3 = []
      window.__tlogs3 = tlogs3
      bridge.timeline = { log: async (evt) => { tlogs3.push(evt) } }
    `,
    script: compose(
      // 第一轮：模型输出【目标确认】文本标记（降级——不产卡，触发引导）
      [[chunk.content('好的。【目标确认：做一个待办应用】'), chunk.done()]],
      // 第二轮：模型收到引导后改用 propose_plan 合并卡（一轮改道闭环）
      [
        [
          toolCall.proposePlan('单文件落地', [{ path: 'app.ts', reason: '入口' }], {
            goal: '做一个待办应用',
          }),
          chunk.done(),
        ],
      ],
    ),
  })
  await startFromScratch(page, '做个待办应用')
  // 降级：第一轮标记 → 不弹任何确认卡（text_fallback 打点 + silent 引导 → 第二轮工具）
  await expectVisible(page.getByRole('button', { name: '确认执行' }), 15000)
  // 合并卡由第二轮 propose_plan 弹出（一轮改道完成——模型已改用工具）
  await expectText(page.locator('.nf-confirmcard'), '做一个待办应用', 5000)
  // text_fallback 打点存在（marker=goal）
  const tlogs = await page.evaluate(
    () =>
      (window as unknown as { __tlogs3: Array<{ type: string; detail?: { marker?: string } }> })
        .__tlogs3,
  )
  const fb = tlogs.find((l) => l.type === 'protocol.text_fallback')
  expect(fb).toBeTruthy()
  expect(fb?.detail?.marker).toBe('goal')
  // 一轮改道：chatCount = 2（第一轮标记 + 第二轮工具——引导 send 是 silent 不计入 chat 脚本轮）
  expect(
    await page.evaluate(() => (window as unknown as { __nfChatCount: number }).__nfChatCount),
  ).toBe(2)
})

// V1.5 S4 Task 4.6（S3-Sp-3）：ask_user 选项按钮化——options 渲染为可点选按钮（复用 candidates 样式），
// 点选 → 对应文本作为用户消息发送（输入框主通道不变——打字与点选等价）；已回应后按钮转已回复态
test('S3-4：ask_user 选项按钮化——点选发送 + 已回应禁用（输入备选通道不变）', async ({ page }) => {
  const h = await installMockBridge(page, {
    project: 'open',
    manualEmit: true,
  })
  await enterWorkspace(page)
  await sendChat(page, '做什么样的应用')
  await h.emit([
    toolCall.askUser('想要哪种应用？', 'approach_choice', [
      { label: '待办清单', description: '简单易上手' },
      { label: '记账本', description: '带统计' },
    ]),
    chunk.done(),
  ])
  // 选项按钮可见（复用 nf-candidates 样式）
  await expectVisible(page.locator('.nf-candidates__btn', { hasText: '待办清单' }), 10000)
  await expectVisible(page.locator('.nf-candidates__btn', { hasText: '记账本' }), 5000)
  // 点选 → 对应文本作为用户消息发送
  await page.locator('.nf-candidates__btn', { hasText: '待办清单' }).click()
  await expectText(page.locator('.nf-msg--user').last(), '待办清单', 10000)
  // 已回应 → 按钮转已回复态（禁用）
  await expect(page.locator('.nf-candidates__btn--chosen').first()).toBeVisible({ timeout: 10000 })
  // 备选通道：文本输入仍可发送（点选后继续打字——新决策点）
  await sendChat(page, '就待办清单吧')
  await expectText(page.locator('.nf-msg--user').last(), '就待办清单吧', 10000)
})

// A-015（V1.5-S4）：对账失败防死循环上限（≥2 次停止自动引导）→ 状态栏用户可见提示
// （引导注入消息不存在——用户不知道对账未通过；状态栏非侵入提示对齐 needs-human 模式）
test('S4-3b：对账持续失败达引导上限 → 状态栏提示可见（A-015 用户侧提示）', async ({ page }) => {
  await installMockBridge(page, {
    project: 'none',
    // extraInit 逃生舱：V1a mock（核验恒失败——verifyCompletion 永不通过）
    extraInit: `
      bridge.completion = {
        verify: async (commands) => ({
          results: Object.fromEntries(commands.map((c) => [c, { ok: false, output: '失败' }])),
          existing: [],
        }),
      }
    `,
    script: compose(
      mergedPlanProposeLines('完成待办应用', ['/test/app.ts（核心）']),
      [[toolCall.write('/test/app.ts', 'x'), chunk.done()]],
      // 引导 send 每次触发下一轮——3 轮 completion：第 1/2 次自动引导（计数 1/2），第 3 次达上限 → 状态栏提示
      [
        [
          toolCall.reportCompletion('完成', [{ command: 'ls dist', passed: true }], []),
          chunk.done(),
        ],
      ],
      [
        [
          toolCall.reportCompletion('完成', [{ command: 'ls dist', passed: true }], []),
          chunk.done(),
        ],
      ],
      [
        [
          toolCall.reportCompletion('完成', [{ command: 'ls dist', passed: true }], []),
          chunk.done(),
        ],
      ],
    ),
  })
  await startFromScratch(page, '做个待办应用')
  await expectVisible(page.getByRole('button', { name: '确认执行' }), 10000)
  await page.getByRole('button', { name: '确认执行' }).click()
  // 达防死循环上限 → 状态栏提示可见（不再自动重试）
  await expectVisible(page.getByText(/证据对账未通过/), 20000)
})
