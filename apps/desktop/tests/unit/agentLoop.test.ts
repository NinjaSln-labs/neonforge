import { describe, it, expect } from 'vitest'
import {
  evaluateTurnProgress,
  detectStuck,
  initialStuckState,
  summarizeCapability,
  isQuestionLike,
  isConfirmIntent,
  isApprovalIntent,
  shouldNudgeProposeAfterResearch,
  shouldNudgeProposeAfterPlanReject,
  shouldNudgeReportAfterEvidenceMissing,
  detectChainStall,
  initialChainStallState,
} from '../../src/domain/agentLoop'

// 领域层：progress-aware 卡住检测（2026-08-06 DDD 落地——行业调研 tavily+serper 双源：activity≠progress + 连续无进展升级 + needs-human）

describe('ProgressEvaluator（单轮进展评估）', () => {
  it('write/edit 成功 = 真实产出（artifactProduced）', () => {
    const p = evaluateTurnProgress({
      toolCalls: [{ name: 'edit', status: 'done', file: 'main.js' }],
      content: '改好了',
    })
    expect(p.artifactProduced).toBe(true)
  })

  // 2026-08-14 缝隙 2：副作用工具成功（bash 安装/验证）也算进展——安装/验证阶段不再被 escalate 打断合法链
  it('副作用工具成功 = 进展（sideEffectSucceeded——bash 安装/验证）；只读 bash 成功不算', () => {
    const install = evaluateTurnProgress({
      toolCalls: [{ name: 'bash', status: 'done', command: 'npm install three' }],
      content: '',
    })
    expect(install.sideEffectSucceeded).toBe(true)
    const readonly = evaluateTurnProgress({
      toolCalls: [{ name: 'bash', status: 'done', command: 'ls -la' }],
      content: '',
    })
    expect(readonly.sideEffectSucceeded).toBe(false) // 防换文件/换只读命令假装进展（坑 81）
  })

  // 2026-12-02：原 `readNewFile`/`prevReadFiles` 已删除（生产零消费方，见 agentLoop.ts 注释）。
  // 原测试「read 新文件 = 新信息」随字段删除；此处改为锁定删除后**行为不变**的关键点：
  // 连续 read 不同文件仍然不被判为 progress（read 从未进入 detectStuck 的进展分支）。
  it('read 工具不论新旧文件都不算进展（readNewFile 删除后行为不变）', () => {
    const t = evaluateTurnProgress({
      toolCalls: [{ name: 'read', status: 'done', file: 'other.js' }],
      content: '',
    })
    expect(t.artifactProduced).toBe(false)
    expect(t.sideEffectSucceeded).toBe(false)
    const r = detectStuck({ turn: t, prev: initialStuckState })
    expect(r.event?.type).toBe('no-progress') // 第一轮仅累积（未被误判为进展而重置）
    expect(r.state.consecutiveNoProgress).toBe(1)
  })

  it('问句/沟通/完成态 = 正常对话（排除——不算停滞）', () => {
    expect(evaluateTurnProgress({ toolCalls: [], content: '这样可以吗？' }).isQuestion).toBe(true)
    expect(
      evaluateTurnProgress({ toolCalls: [], content: '我先和你确认一下' }).isCommunication,
    ).toBe(true)
    expect(evaluateTurnProgress({ toolCalls: [], content: '游戏已经做好了' }).isDone).toBe(true)
  })

  // S5 spec TDD 网格：推进检测统一（设计 §8.1 B 331——结构化提议/完成声明带证据视为推进）
  it('S5：结构化提议输出 = 推进（proposed——【目标确认】/【执行方案】/【已达成】信号）', () => {
    expect(
      evaluateTurnProgress({
        toolCalls: [],
        content: '好的。【目标确认：做个游戏】',
      }).proposed,
    ).toBe(true)
    expect(
      evaluateTurnProgress({
        toolCalls: [],
        content: '【执行方案】\n- a.js',
      }).proposed,
    ).toBe(true)
    expect(
      evaluateTurnProgress({
        toolCalls: [],
        content: '【已达成】\n完成了。',
      }).proposed,
    ).toBe(true)
    // 纯文本承诺不算结构化提议（「只说不做」判定保留——坑 79）
    expect(evaluateTurnProgress({ toolCalls: [], content: '我接下来就改。' }).proposed).toBe(false)
  })

  it('S5：完成声明带验证证据 = 推进（providedEvidence——parseCompletionClaim 判定）', () => {
    expect(
      evaluateTurnProgress({
        toolCalls: [],
        content: '【已达成】\n完成。\n验证证据：\n- ls dist（通过）',
      }).providedEvidence,
    ).toBe(true)
    expect(
      evaluateTurnProgress({ toolCalls: [], content: '【已达成】\n完成了。' }).providedEvidence,
    ).toBe(false)
  })
})

describe('StuckDetector（卡住检测——连续无进展升级）', () => {
  const turn = (
    over: Partial<
      Parameters<typeof evaluateTurnProgress>[0] & {
        toolCalls: Array<{ name: string; status: string; file?: string }>
      }
    > = {},
  ) => {
    const toolCalls = over.toolCalls ?? []
    const content = over.content ?? ''
    return evaluateTurnProgress({
      toolCalls: toolCalls as Array<{ name: string; status: string; file?: string }>,
      content,
    })
  }
  const noProgressTurn = () => turn({ toolCalls: [], content: '我看到了，问题是阴影导致卡顿' }) // 分析结论无工具

  it('连续无进展 2 轮 → escalate（升级续聊）', () => {
    const r1 = detectStuck({ turn: noProgressTurn(), prev: initialStuckState })
    expect(r1.event?.type).toBe('no-progress') // 第一轮仅累积
    expect(r1.state.consecutiveNoProgress).toBe(1)
    const r2 = detectStuck({ turn: noProgressTurn(), prev: r1.state })
    expect(r2.event?.type).toBe('escalate')
    expect(r2.event).toMatchObject({ type: 'escalate' })
  })

  // 2026-08-14 缝隙 2：安装/验证阶段（bash 成功）→ 停滞计数重置——不 escalate 打断合法工具链
  it('副作用工具成功（bash 安装）→ 重置停滞计数（不 escalate）', () => {
    const r1 = detectStuck({ turn: noProgressTurn(), prev: initialStuckState }) // 累积 1
    const installing = evaluateTurnProgress({
      toolCalls: [{ name: 'bash', status: 'done', command: 'npm install three' }],
      content: '',
    })
    const r2 = detectStuck({ turn: installing, prev: r1.state }) // 进展 → 重置
    expect(r2.state).toEqual(initialStuckState)
    const r3 = detectStuck({ turn: noProgressTurn(), prev: r2.state }) // 重新累积
    expect(r3.event?.type).toBe('no-progress')
  })

  it('升级 2 次仍无进展 → needs-human（转用户——行业 needs_human）', () => {
    const r1 = detectStuck({ turn: noProgressTurn(), prev: initialStuckState }) // no-progress
    const r2 = detectStuck({ turn: noProgressTurn(), prev: r1.state }) // escalate（第 1 次升级）
    const r3 = detectStuck({ turn: noProgressTurn(), prev: r2.state }) // no-progress（升级后重置重新累积）
    const r4 = detectStuck({ turn: noProgressTurn(), prev: r3.state }) // escalate 且 esc>=2 → needs-human
    expect(r4.event?.type).toBe('needs-human')
  })

  it('有进展（write/edit）→ 重置计数（行业：恢复即重置）', () => {
    const r1 = detectStuck({ turn: noProgressTurn(), prev: initialStuckState })
    const progressTurn = turn({ toolCalls: [{ name: 'edit', status: 'done' }], content: '' })
    const r2 = detectStuck({ turn: progressTurn, prev: r1.state })
    expect(r2.state.consecutiveNoProgress).toBe(0)
    expect(r2.event).toBeUndefined()
  })

  it('问句/完成态 → 重置（模型在等用户/已完成——非停滞）', () => {
    const r1 = detectStuck({ turn: noProgressTurn(), prev: initialStuckState })
    const r2 = detectStuck({ turn: turn({ content: '游戏做好了' }), prev: r1.state })
    expect(r2.state.consecutiveNoProgress).toBe(0)
    expect(r2.event).toBeUndefined()
  })

  // 2026-08-06 任务完成度（deepcode unimplemented_files 借鉴——approve-files 规划文件 vs 产出）
  it('规划文件全部产出 → 无工具结束 = 阶段完成（不 escalate）', () => {
    const planned = new Set(['index.html', 'main.js'])
    const produced = new Set(['index.html', 'main.js'])
    const doneTurn = evaluateTurnProgress({
      toolCalls: [],
      content: '文件都写完了',
      plannedFiles: planned,
      producedFiles: produced,
    })
    expect(doneTurn.hasPlannedFiles).toBe(true)
    expect(doneTurn.hasRemainingPlanned).toBe(false)
    const r = detectStuck({ turn: doneTurn, prev: { consecutiveNoProgress: 1, escalations: 0 } })
    expect(r.event).toBeUndefined() // 任务完成——不停滞
    expect(r.state.consecutiveNoProgress).toBe(0)
  })

  it('规划文件未全部产出 → 无工具结束 = 任务未完成（escalate 消息带剩余数）', () => {
    const planned = new Set(['index.html', 'main.js'])
    const produced = new Set(['index.html']) // main.js 未产出
    const incompleteTurn = evaluateTurnProgress({
      toolCalls: [],
      content: '我看到了问题',
      plannedFiles: planned,
      producedFiles: produced,
    })
    expect(incompleteTurn.hasRemainingPlanned).toBe(true)
    expect(incompleteTurn.remainingCount).toBe(1)
    const r1 = detectStuck({ turn: incompleteTurn, prev: initialStuckState })
    const r2 = detectStuck({ turn: incompleteTurn, prev: r1.state })
    expect(r2.event?.type).toBe('escalate')
    expect(r2.event && 'message' in r2.event ? r2.event.message : '').toContain(
      '规划文件还有 1 个没写',
    )
  })

  // 2026-08-06 补充（用户「清单来源不只 approve-files」——③ projectFiles 项目文件树产出校验）
  it('规划文件出现在项目文件树（projectFiles）→ 视为已产出（比 write 记录可靠——回滚/删除不在树中）', () => {
    const planned = new Set(['index.html', 'main.js'])
    const produced = new Set(['index.html']) // write 记录只有 index.html
    const projectFiles = new Set(['index.html', 'main.js']) // 但 main.js 已在文件树（树刷新确认产出）
    const turn = evaluateTurnProgress({
      toolCalls: [],
      content: '都写好了',
      plannedFiles: planned,
      producedFiles: produced,
      projectFiles,
    })
    expect(turn.hasRemainingPlanned).toBe(false) // 树中已有 → 无剩余
    const r = detectStuck({ turn, prev: { consecutiveNoProgress: 1, escalations: 0 } })
    expect(r.event).toBeUndefined()
  })

  // S5 spec TDD 网格：StuckDetector 对齐（§8.1 B 331——proposed/providedEvidence 轮 = 推进——
  // 模型在走决策点流程不被 escalate 打断——坑 99 教训扩展）
  it('S5：结构化提议轮（proposed）→ 停滞计数重置（不 escalate——模型在走决策点流程）', () => {
    const proposedTurn = evaluateTurnProgress({
      toolCalls: [],
      content: '好的。【目标确认：做个游戏】',
    })
    expect(proposedTurn.proposed).toBe(true)
    const r = detectStuck({
      turn: proposedTurn,
      prev: { consecutiveNoProgress: 1, escalations: 0 },
    })
    expect(r.state.consecutiveNoProgress).toBe(0)
    expect(r.event).toBeUndefined()
  })

  it('S5：完成声明带证据轮（providedEvidence）→ 停滞计数重置（证据对账流程不打断）', () => {
    const evidenceTurn = evaluateTurnProgress({
      toolCalls: [],
      content: '【已达成】\n完成。\n验证证据：\n- ls dist（通过）',
    })
    expect(evidenceTurn.providedEvidence).toBe(true)
    const r = detectStuck({
      turn: evidenceTurn,
      prev: { consecutiveNoProgress: 1, escalations: 0 },
    })
    expect(r.state.consecutiveNoProgress).toBe(0)
    expect(r.event).toBeUndefined()
  })

  it('S5：纯文本承诺（无结构化提议）连续 2 轮 → 仍 escalate（「只说不做」判定保留——坑 79）', () => {
    const textOnly = evaluateTurnProgress({
      toolCalls: [],
      content: '我马上就去改，稍等。',
    })
    expect(textOnly.proposed).toBe(false)
    expect(textOnly.providedEvidence).toBe(false)
    const r1 = detectStuck({ turn: textOnly, prev: initialStuckState })
    expect(r1.event?.type).toBe('no-progress')
    const r2 = detectStuck({ turn: textOnly, prev: r1.state })
    expect(r2.event?.type).toBe('escalate')
  })
})

// 2026-08-08 O2 处理（用户「check-capability 默认不向用户展示，只有检测后需要用户实质确认的时候展示」）：
// 能力检测结果判定——是否需要用户实质决策（missing/failed）+ 人类化摘要（领域层纯函数——L1 可测）
describe('summarizeCapability（能力检测结果——是否需用户决策）', () => {
  it('能力全部 ready → 无需用户决策（needsUser=false——工具卡默认隐藏）', () => {
    const r = summarizeCapability({
      capabilities: [
        { id: 'text-edit', status: 'ready' },
        { id: 'node-runtime', status: 'ready' },
      ],
    })
    expect(r.needsUser).toBe(false)
    expect(r.summary).toContain('能力齐备')
  })

  it('存在 missing/failed → 需要用户决策（needsUser=true——工具卡展示）+ 摘要列出缺失', () => {
    const r = summarizeCapability({
      capabilities: [
        { id: 'text-edit', status: 'ready' },
        { id: 'node-runtime', status: 'missing', detail: 'node 未安装' },
        { id: 'dev-tools', status: 'failed' },
      ],
    })
    expect(r.needsUser).toBe(true)
    expect(r.summary).toContain('node-runtime')
    expect(r.summary).toContain('dev-tools')
    expect(r.summary).toContain('缺失')
  })

  it('无 capabilities 字段 → 视为无需决策（防御）', () => {
    expect(summarizeCapability({}).needsUser).toBe(false)
    expect(summarizeCapability(undefined).needsUser).toBe(false)
  })
})

// 2026-08-07 根因 2（冒烟 13）：待授权轮（need-approval——模型停住等用户批准）不算停滞——不 escalate（授权流不许打断）
describe('StuckDetector 待授权轮排除（根因 2——write 授权卡被当无产出 escalate 打断授权流）', () => {
  const baseInput = {
    toolCalls: [],
    content: 'text',
    plannedFiles: new Set<string>(['/p/a.js']),
    producedFiles: new Set<string>(),
  }
  it('need-approval 工具（write 授权卡）→ 连续多轮不 escalate（重置——等用户批准不是卡住）', () => {
    let state = initialStuckState
    for (let i = 0; i < 5; i++) {
      const turn = evaluateTurnProgress({
        ...baseInput,
        toolCalls: [{ name: 'write', status: 'need-approval', file: '/p/a.js' }],
      })
      const r = detectStuck({ turn, prev: state })
      state = r.state
      expect(r.event?.type ?? 'none').not.toBe('escalate')
      expect(r.event?.type ?? 'none').not.toBe('needs-human')
    }
  })
  it('plan-approval 卡同理（approve-files 待批准——不 escalate）', () => {
    let state = initialStuckState
    for (let i = 0; i < 4; i++) {
      const turn = evaluateTurnProgress({
        ...baseInput,
        toolCalls: [{ name: 'approve-files', status: 'file-approval' }],
      })
      const r = detectStuck({ turn, prev: state })
      state = r.state
      expect(r.event?.type ?? 'none').not.toBe('escalate')
    }
  })
  it('对照：无工具纯文本（无待授权）连续 2 轮 → 仍 escalate（原行为保留——真卡住检测不退化）', () => {
    let state = initialStuckState
    let escalated = false
    for (let i = 0; i < 3; i++) {
      const turn = evaluateTurnProgress({ ...baseInput, toolCalls: [] })
      const r = detectStuck({ turn, prev: state })
      state = r.state
      if (r.event?.type === 'escalate') escalated = true
    }
    expect(escalated).toBe(true)
  })
})

// 2026-08-15 D6：目标确认兜底词表（V1.5-S4 2026-11-24 审计批次 9 全量退役——goalFallbackTrigger 已删除；
// 目标提议唯一来源 = 结构化 propose_goal。此组保留 isQuestionLike 语义锁定，防未来兜底重启时无词表可依）。
describe('isQuestionLike（问句判定——渲染层兜底退役后仍为共享词表）', () => {
  it('问句 → true（征询确认/澄清提问同属问句）', () => {
    expect(isQuestionLike('可以吗？')).toBe(true)
    expect(isQuestionLike('这个方案行不行？')).toBe(true)
    expect(isQuestionLike('敌人什么样？一关还是波次？')).toBe(true)
  })
  it('非问句 → false', () => {
    expect(isQuestionLike('我先看看项目结构。')).toBe(false)
    expect(isQuestionLike('文件已整理完成。')).toBe(false)
    expect(isQuestionLike('')).toBe(false)
  })
})

// 2026-08-22 #6 真机体验闭环（问题 2——P1）：isConfirmIntent 词表裸子串误伤
// 真机取证：用户 pending 期输入「先给我文件清单，我看了再确认执行」→ 含「确认执行」子串 → 误判确认
// → planConfirmed=true（task.execution_confirmed）→ 方案卡自动消失 + 未确认就放行——确认卡形同虚设
describe('isConfirmIntent（确认语义判定——条件式/将来时排除）', () => {
  it('纯确认词 → 确认（保持既有语义）', () => {
    expect(isConfirmIntent('行')).toBe(true)
    expect(isConfirmIntent('好')).toBe(true)
    expect(isConfirmIntent('可以')).toBe(true)
    expect(isConfirmIntent('确认')).toBe(true)
    expect(isConfirmIntent('按这个方案')).toBe(true)
    expect(isConfirmIntent('就这么办')).toBe(true)
    expect(isConfirmIntent('继续')).toBe(true)
    expect(isConfirmIntent('动手吧')).toBe(true)
  })
  // S5 真机 2026-12-01：sysPrompt ⑮ 引导用户在解决卡待确认时回「已解决」——
  // 该词自 2026-08-30 P2-4 入表，但一直没有单测锁定（真机验收里也属未验证项）。
  it('「已解决」/「解决了」→ 确认（S5 打字闭环通道——sysPrompt ⑮ 引导词）', () => {
    expect(isConfirmIntent('已解决')).toBe(true)
    expect(isConfirmIntent('解决了')).toBe(true)
    expect(isConfirmIntent('已解决！')).toBe(true)
    expect(isConfirmIntent('已解决，谢谢')).toBe(false) // 带附加内容不是纯确认词——走隐式拒绝/新意图
    expect(isConfirmIntent('还没解决')).toBe(false) // 否定
  })
  it('含确认子串但带条件/顺序前缀 → 不确认（#6 真机取证：先…再确认执行）', () => {
    expect(isConfirmIntent('先给我文件清单，我看了再确认执行')).toBe(false)
    expect(isConfirmIntent('先看看方案，确认后再动手')).toBe(false)
    expect(isConfirmIntent('等我看完文件清单再确认')).toBe(false)
    expect(isConfirmIntent('我看一下再确认')).toBe(false)
    expect(isConfirmIntent('先确认一下方案')).toBe(false)
  })
  // S5 真机 2026-12-01 P1-D：卡片按钮的固定文案（fromCard）不在词表——
  // 用户照抄/手打同一句话（「确认，按方案执行」）时被判隐式拒绝
  // （真机 seq 92/94：task.plan_rejected + decision.reject(direction=「确认，按方案执行」)）。
  // 按钮路径靠 fromCard 跳过分流，但打字路径必须被词表识别——两条通道语义必须一致。
  it('卡片按钮固定文案 → 打字通道同样确认（P1-D：卡文案 = 最自然的打字确认）', () => {
    expect(isConfirmIntent('确认，目标清楚了')).toBe(true)
    expect(isConfirmIntent('确认，按方案执行')).toBe(true)
    expect(isConfirmIntent('确认，继续')).toBe(true)
  })
  it('卡文案 + 附加内容 → 不确认（保持「纯确认词」语义）', () => {
    expect(isConfirmIntent('确认，目标清楚了，但我还要加个登录页')).toBe(false)
    expect(isConfirmIntent('确认，按方案执行吧，速度快点')).toBe(false)
  })
  it('否定语义 → 不确认', () => {
    expect(isConfirmIntent('先别确认')).toBe(false)
    expect(isConfirmIntent('不要按这个方案')).toBe(false)
    expect(isConfirmIntent('暂时不确认')).toBe(false)
  })
  it('问句/征询 → 不确认（是决策征询非确认）', () => {
    expect(isConfirmIntent('可以吗？')).toBe(false)
    expect(isConfirmIntent('确认执行吗？')).toBe(false)
    expect(isConfirmIntent('按这个方案可以吗')).toBe(false)
  })
})

// 2026-11-15 代码审查：approval 期文本批准只认明确批准词——裸子串「批准/同意」曾被否定句命中
// （「我不同意执行这个命令」会自动批掉全部待授权工具调用）。
describe('isApprovalIntent（approval 期文本批准）', () => {
  it('明确批准词 → 批准', () => {
    expect(isApprovalIntent('行')).toBe(true)
    expect(isApprovalIntent('好')).toBe(true)
    expect(isApprovalIntent('可以')).toBe(true)
    expect(isApprovalIntent('批准')).toBe(true)
    expect(isApprovalIntent('同意')).toBe(true)
    expect(isApprovalIntent('确认！')).toBe(true)
  })
  it('否定/条件/完整句 → 不批准（不得由子串触发）', () => {
    expect(isApprovalIntent('我不同意执行这个命令')).toBe(false)
    expect(isApprovalIntent('先不要批准')).toBe(false)
    expect(isApprovalIntent('暂时不批准这个操作')).toBe(false)
    expect(isApprovalIntent('同意吗？')).toBe(false)
    expect(isApprovalIntent('我同意执行这个命令')).toBe(false)
    expect(isApprovalIntent('批准执行后告诉我')).toBe(false)
    expect(isApprovalIntent('继续')).toBe(false)
  })
})

describe('shouldNudgeProposeAfterResearch（分析期 research→propose）', () => {
  const base = {
    planConfirmed: false, // P3b（ADR-024）：入参改 planConfirmed 口径
    pending: 'none' as const,
    toolNamesThisTurn: ['web_search', 'web_fetch'],
    webOnlyStreak: 2,
    alreadyNudged: false,
  }
  it('streak≥2 仅 web + 未确认 → nudge 含 propose_plan（P3b：唯一提议入口）', () => {
    const r = shouldNudgeProposeAfterResearch(base)
    expect(r.nudge).toBe(true)
    if (r.nudge) expect(r.message).toContain('propose_plan')
    if (r.nudge) expect(r.message).not.toContain('propose_goal')
  })
  it('streak<2 → 不触发', () => {
    expect(shouldNudgeProposeAfterResearch({ ...base, webOnlyStreak: 1 }).nudge).toBe(false)
  })
  it('已确认方案（即合并卡确认过目标）→ 不触发', () => {
    expect(shouldNudgeProposeAfterResearch({ ...base, planConfirmed: true }).nudge).toBe(false)
  })
  it('pending 非 none → 不触发', () => {
    expect(shouldNudgeProposeAfterResearch({ ...base, pending: 'goal' }).nudge).toBe(false)
  })
  it('已 nudge → 不触发', () => {
    expect(shouldNudgeProposeAfterResearch({ ...base, alreadyNudged: true }).nudge).toBe(false)
  })
  it('含 write → 不触发（非纯 web）', () => {
    expect(
      shouldNudgeProposeAfterResearch({
        ...base,
        toolNamesThisTurn: ['web_search', 'write'],
      }).nudge,
    ).toBe(false)
  })
  it('本轮无工具 → 不触发', () => {
    expect(shouldNudgeProposeAfterResearch({ ...base, toolNamesThisTurn: [] }).nudge).toBe(false)
  })
})

describe('shouldNudgeProposeAfterPlanReject（拒方案后催重提）', () => {
  const base = {
    goalConfirmed: true,
    planConfirmed: false,
    pending: 'none',
    planWasRejected: true,
    alreadyNudged: false,
    toolNamesThisTurn: [] as string[],
  }
  it('goal 已确认 + 曾拒方案 + 纯文本收尾 → nudge 含 propose_plan', () => {
    const r = shouldNudgeProposeAfterPlanReject(base)
    expect(r.nudge).toBe(true)
    if (r.nudge) {
      expect(r.message).toContain('propose_plan')
      expect(r.message).toContain('report_completion')
    }
  })
  it('未拒过方案 → 不触发', () => {
    expect(shouldNudgeProposeAfterPlanReject({ ...base, planWasRejected: false }).nudge).toBe(false)
  })
  it('方案已确认 → 不触发', () => {
    expect(shouldNudgeProposeAfterPlanReject({ ...base, planConfirmed: true }).nudge).toBe(false)
  })
  it('本轮已 propose_plan → 不触发', () => {
    expect(
      shouldNudgeProposeAfterPlanReject({ ...base, toolNamesThisTurn: ['propose_plan'] }).nudge,
    ).toBe(false)
  })
  it('本轮有其它工具 → 不触发（等纯文本收尾）', () => {
    expect(shouldNudgeProposeAfterPlanReject({ ...base, toolNamesThisTurn: ['read'] }).nudge).toBe(
      false,
    )
  })
  it('已 nudge → 不触发', () => {
    expect(shouldNudgeProposeAfterPlanReject({ ...base, alreadyNudged: true }).nudge).toBe(false)
  })
})

describe('shouldNudgeReportAfterEvidenceMissing（证据门拒后催再 report）', () => {
  const base = {
    planConfirmed: true,
    pending: 'none',
    evidenceWasMissing: true,
    alreadyNudged: false,
    toolNamesThisTurn: [] as string[],
  }
  it('plan 已确认 + 曾 evidence_missing + 纯文本收尾 → nudge 含 report_completion', () => {
    const r = shouldNudgeReportAfterEvidenceMissing(base)
    expect(r.nudge).toBe(true)
    if (r.nudge) {
      expect(r.message).toContain('report_completion')
      expect(r.message).toContain('不要只用文字')
    }
  })
  it('未曾 evidence_missing → 不触发', () => {
    expect(
      shouldNudgeReportAfterEvidenceMissing({ ...base, evidenceWasMissing: false }).nudge,
    ).toBe(false)
  })
  it('方案未确认 → 不触发', () => {
    expect(shouldNudgeReportAfterEvidenceMissing({ ...base, planConfirmed: false }).nudge).toBe(
      false,
    )
  })
  it('本轮已 report_completion → 不触发', () => {
    expect(
      shouldNudgeReportAfterEvidenceMissing({
        ...base,
        toolNamesThisTurn: ['report_completion'],
      }).nudge,
    ).toBe(false)
  })
  it('本轮有其它工具 → 不触发', () => {
    expect(
      shouldNudgeReportAfterEvidenceMissing({ ...base, toolNamesThisTurn: ['bash'] }).nudge,
    ).toBe(false)
  })
  it('已 nudge → 不触发', () => {
    expect(shouldNudgeReportAfterEvidenceMissing({ ...base, alreadyNudged: true }).nudge).toBe(
      false,
    )
  })
})

// 2026-12-04（用户裁定「长程任务不应该限制回合」）：工具链停滞判定——替代旧的 depth>=40 硬闸。
// 契约：只看进展不看轮数；有副作用产出即重置；连续 8 轮无产出 → escalate；升级 2 次 → needs-human。
describe('detectChainStall（工具链停滞——替代回合数硬闸）', () => {
  const readCall = { name: 'read', status: 'done', command: '' }
  const writeCall = { name: 'write', status: 'done', file: 'a.js', command: '' }
  const bashInstall = { name: 'bash', status: 'done', command: 'npm install' }

  const run = (
    calls: Array<{ name: string; status: string; file?: string; command?: string }>,
    prev: typeof initialChainStallState,
  ) => detectChainStall({ toolCalls: calls, prev })

  it('空转很多轮也不会「按轮数交卷」——只有连续无产出才升级', () => {
    // 15 轮连续 read（无产出）：第 8 轮 escalate、第 9 轮起重新计数、第 16 轮再次 escalate（不转人工）
    let st = initialChainStallState
    let escalations = 0
    for (let i = 0; i < 15; i++) {
      const r = run([readCall], st)
      st = r.state
      if (r.event?.type === 'escalate') escalations++
      expect(r.event?.type).not.toBe('needs-human') // 15 轮远超旧 40 轮硬闸的一半，但绝不转人工
    }
    expect(escalations).toBe(1) // 第 8 轮一次；第 16 轮还没到
  })

  it('连续无产出：8 轮 escalate ×1、16 轮 ×2、24 轮转人工（8×3）', () => {
    let st = initialChainStallState
    const events: Array<string | undefined> = []
    for (let i = 0; i < 24; i++) {
      const r = run([readCall], st)
      st = r.state
      events.push(r.event?.type)
    }
    // 事件序列：第 8/16 轮 escalate、第 24 轮 needs-human（其余为 no-progress）
    expect(events.filter((e) => e === 'escalate')).toHaveLength(2)
    expect(events.filter((e) => e === 'needs-human')).toHaveLength(1)
    expect(events[7]).toBe('escalate')
    expect(events[15]).toBe('escalate')
    expect(events[23]).toBe('needs-human')
  })

  it('任一轮有副作用产出 → 计数与升级全部重置（恢复即重置）', () => {
    let st = initialChainStallState
    // 先累积到升级一次
    for (let i = 0; i < 8; i++) st = run([readCall], st).state
    expect(st.escalations).toBe(1)
    // 一次 write 成功 → 全部清零
    const r = run([writeCall], st)
    expect(r.event).toBeUndefined()
    expect(r.state).toEqual(initialChainStallState)
  })

  it('bash 安装类成功算进展（与 StuckDetector 同源）；只读 bash 不算', () => {
    expect(run([bashInstall], initialChainStallState).state).toEqual(initialChainStallState)
    const readBash = { name: 'bash', status: 'done', command: 'cat a.txt' }
    let st = initialChainStallState
    for (let i = 0; i < 7; i++) st = run([readBash], st).state
    expect(st.noProgressStreak).toBe(7) // 只读 bash 不重置
  })

  it('失败的工具不重置计数（失败重试 ≠ 进展）', () => {
    let st = initialChainStallState
    for (let i = 0; i < 7; i++) st = run([readCall], st).state
    expect(st.noProgressStreak).toBe(7)
    const failedWrite = { name: 'write', status: 'error' }
    const r = run([failedWrite], st)
    // 第 8 轮：失败 write 不算进展 → 计数到 8 触发 escalate（状态清零——升级后重新计数）
    expect(r.event?.type).toBe('escalate')
    expect(r.state.escalations).toBe(1)
  })

  it('escalate 文案带剩余规划文件提示', () => {
    let st = initialChainStallState
    for (let i = 0; i < 7; i++) st = run([readCall], st).state
    const r = detectChainStall({
      toolCalls: [readCall],
      prev: st,
      hasRemainingPlanned: true,
      remainingCount: 3,
    })
    expect(r.event?.type).toBe('escalate')
    if (r.event?.type === 'escalate') {
      expect(r.event.message).toContain('规划文件还有 3 个没写')
      expect(r.event.message).toContain('write/edit')
    }
  })
})
