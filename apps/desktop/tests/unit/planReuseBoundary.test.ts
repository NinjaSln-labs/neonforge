import { describe, it, expect } from 'vitest'
import { findPlanProposalInCurrentTurn } from '../../src/renderer/useChatStream'
import type { PlanProposal } from '../../src/domain/conversationState'
import type { ToolCallMsg } from '../../src/renderer/ConversationPanel'

// S5 真机 2026-12-01 P1-A：占位执行确认卡的历史方案复用必须限定在当前任务边界内。
// 原实现从整个历史回搜 propose_plan——新任务里 write/bash 被方案门拦下时，把**上一任务**的
// 方案原样弹出来（真机实证：起服务任务弹出「改页面标题」方案，用户被迫点「重出」）。

const mkPlan = (summary: string): PlanProposal => ({
  summary,
  files: [{ path: 'index.html', reason: 'x' }],
  assumptions: [],
  verificationPlan: [],
})

const planCall = (summary: string): ToolCallMsg => ({
  name: 'propose_plan',
  args: { summary, files: [{ path: 'index.html' }] },
  status: 'done',
})

describe('findPlanProposalInCurrentTurn（P1-A——任务边界内的方案复用）', () => {
  it('当前回合内的 propose_plan → 复用', () => {
    const messages = [
      { role: 'user' as const, toolCalls: [] },
      { role: 'assistant' as const, toolCalls: [planCall('本任务方案')] },
    ]
    const reused = findPlanProposalInCurrentTurn(messages, () => mkPlan('本任务方案'))
    expect(reused?.summary).toBe('本任务方案')
  })

  it('上一任务的 propose_plan（最后一条用户消息之前）→ 不复用', () => {
    const messages = [
      { role: 'user' as const, toolCalls: [] },
      { role: 'assistant' as const, toolCalls: [planCall('上一任务方案')] },
      // 新任务的用户消息——边界
      { role: 'user' as const, toolCalls: [] },
      // 本任务：模型调 bash 被拦（没有 propose_plan）
      {
        role: 'assistant' as const,
        toolCalls: [{ name: 'bash', args: { command: 'ls' }, status: 'done' } as ToolCallMsg],
      },
    ]
    const reused = findPlanProposalInCurrentTurn(messages, (args) =>
      String((args as { summary?: string }).summary ?? '').includes('方案')
        ? mkPlan(String((args as { summary?: string }).summary))
        : null,
    )
    expect(reused).toBeNull()
  })

  it('没有用户消息（全新会话）→ 不复用历史 assistant 提议', () => {
    const messages = [{ role: 'assistant' as const, toolCalls: [planCall('孤儿方案')] }]
    const reused = findPlanProposalInCurrentTurn(messages, () => mkPlan('孤儿方案'))
    expect(reused).toBeNull()
  })

  it('当前回合多个 propose_plan → 取最新一个', () => {
    const messages = [
      { role: 'user' as const, toolCalls: [] },
      { role: 'assistant' as const, toolCalls: [planCall('旧提案')] },
      { role: 'assistant' as const, toolCalls: [planCall('新提案')] },
    ]
    const reused = findPlanProposalInCurrentTurn(messages, (args) =>
      mkPlan(String((args as { summary?: string }).summary)),
    )
    expect(reused?.summary).toBe('新提案')
  })

  it('probe 判定不可复用（规范化失败）→ 继续向前找边界内更早的提议', () => {
    const messages = [
      { role: 'user' as const, toolCalls: [] },
      { role: 'assistant' as const, toolCalls: [planCall('可复用')] },
      { role: 'assistant' as const, toolCalls: [planCall('参数坏')] },
    ]
    const reused = findPlanProposalInCurrentTurn(messages, (args) =>
      (args as { summary?: string }).summary === '参数坏' ? null : mkPlan('可复用'),
    )
    expect(reused?.summary).toBe('可复用')
  })
})
