// 2026-11-30 全量审计 P1-5：主进程必须自己复核「自动批准」的文件级边界
//
// 原实现：`decide()` 对 write 只查模块级布尔 `filesApprovedRef`（无路径含义，跨会话共享），
// edit 完全没有规划门控；清单成员判定只存在于 renderer 的 authModel.isInPlan。
// 也就是说安全边界的最外层（main）完全信任最内层（renderer）的判定结果——
// renderer 一旦被污染或出错（例如计划清单与目标不同步、跨任务残留），边界就消失。
// 只有 `approvalSource: 'delegate'` 走了 delegationBoundaryViolation 这条主进程自校验。
//
// 修法：主进程对自动来源（auto/delegate）的 write/edit 一律做成员复核，依据只有两类
// 主进程自己能观察到的事实：
//   ① plannedFilesStore（批准清单 / 方案确认清单）
//   ② 本任务内被 `approvalSource: 'user'` 显式批准过的文件（任务边界 resetTaskTrust 清空）
// 用户显式批准（user 来源）不受影响——那本来就是逐次授权，不需要成员约束。
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'

// plannedFilesStore.instance 依赖 app.getPath('userData')——vitest node 环境无 electron
vi.mock('electron', () => ({
  app: { getPath: () => '/tmp/nf-unit-tools-p15-userdata' },
  shell: { openExternal: async () => {} },
}))

import {
  initTools,
  toolRegistry,
  resetPlanApproved,
  markPlanApproved,
  resetTaskTrust,
} from '../../src/main/tools'
import { getPlannedFilesStore } from '../../src/main/plannedFilesStore.instance'

const TMP = '/tmp/nf-unit-tools-p15'

describe('P1-5：main 侧文件级写边界（自动来源必须落在主进程可见的批准范围内）', () => {
  beforeEach(() => {
    markPlanApproved()
    getPlannedFilesStore().reset()
    resetTaskTrust()
    if (!existsSync(TMP)) mkdirSync(TMP, { recursive: true })
    initTools()
    toolRegistry.setRules([])
  })
  afterEach(() => {
    resetTaskTrust()
    getPlannedFilesStore().reset()
    toolRegistry.setRules([])
    rmSync(TMP, { recursive: true, force: true })
  })

  it('auto 来源 write 清单外 → 拒绝（renderer 的 approved=true 不足以越界）', async () => {
    const planned = path.join(TMP, 'planned.txt')
    const stray = path.join(TMP, 'stray.txt')
    getPlannedFilesStore().addPlan([planned]) // 方案确认清单只含 planned.txt
    const r = await toolRegistry.execute(
      'write',
      { path: stray, content: 'x' },
      { approved: true, approvalSource: 'auto', rootPath: TMP },
    )
    expect(r.ok).toBe(false)
    expect(r.needApproval).toBe(true)
    expect(existsSync(stray)).toBe(false)
  })

  it('auto 来源 write 清单内 → 放行', async () => {
    const planned = path.join(TMP, 'planned.txt')
    getPlannedFilesStore().addPlan([planned])
    const r = await toolRegistry.execute(
      'write',
      { path: planned, content: 'x' },
      { approved: true, approvalSource: 'auto', rootPath: TMP },
    )
    expect(r.ok).toBe(true)
    expect(readFileSync(planned, 'utf-8')).toBe('x')
  })

  it('auto 来源 edit 清单外 → 拒绝（edit 原先在 main 完全没有门控）', async () => {
    const planned = path.join(TMP, 'planned.txt')
    const stray = path.join(TMP, 'stray.txt')
    writeFileSync(planned, 'a\n')
    writeFileSync(stray, 'hello\n')
    getPlannedFilesStore().addPlan([planned])
    const r = await toolRegistry.execute(
      'edit',
      { path: stray, old: 'hello', new: 'pwned' },
      { approved: true, approvalSource: 'auto', rootPath: TMP },
    )
    expect(r.ok).toBe(false)
    expect(r.needApproval).toBe(true)
    expect(readFileSync(stray, 'utf-8')).toBe('hello\n')
  })

  it('auto 来源在任务信任内 → 放行（用户此前对同文件的显式批准）', async () => {
    const file = path.join(TMP, 'trusted.txt')
    writeFileSync(file, 'hello\n')
    // 第一次：用户逐次授权（user 来源）→ main 记入任务信任
    const first = await toolRegistry.execute(
      'edit',
      { path: file, old: 'hello', new: 'first' },
      { approved: true, approvalSource: 'user', rootPath: TMP },
    )
    expect(first.ok).toBe(true)
    // 第二次：renderer 判定「同文件已信任」→ auto 来源。main 应认可自己的记录。
    const second = await toolRegistry.execute(
      'edit',
      { path: file, old: 'first', new: 'second' },
      { approved: true, approvalSource: 'auto', rootPath: TMP },
    )
    expect(second.ok).toBe(true)
    expect(readFileSync(file, 'utf-8')).toBe('second\n')
  })

  it('任务边界清空任务信任 → 同文件的 auto 来源重新被拒', async () => {
    const file = path.join(TMP, 'trusted.txt')
    writeFileSync(file, 'hello\n')
    await toolRegistry.execute(
      'edit',
      { path: file, old: 'hello', new: 'first' },
      { approved: true, approvalSource: 'user', rootPath: TMP },
    )
    resetTaskTrust() // 新目标确认 = 任务边界
    const r = await toolRegistry.execute(
      'edit',
      { path: file, old: 'first', new: 'second' },
      { approved: true, approvalSource: 'auto', rootPath: TMP },
    )
    expect(r.ok).toBe(false)
    expect(r.needApproval).toBe(true)
    expect(readFileSync(file, 'utf-8')).toBe('first\n')
  })

  it('user 来源不受成员约束（逐次授权本来就无需在清单内）', async () => {
    const stray = path.join(TMP, 'stray-user.txt')
    getPlannedFilesStore().addPlan([path.join(TMP, 'planned.txt')])
    const r = await toolRegistry.execute(
      'write',
      { path: stray, content: 'x' },
      { approved: true, approvalSource: 'user', rootPath: TMP },
    )
    expect(r.ok).toBe(true)
    expect(readFileSync(stray, 'utf-8')).toBe('x')
  })

  it('auto 来源根外路径 → 拒绝（任务信任也只在根内生效）', async () => {
    const outside = '/tmp/nf-p15-outside.txt'
    try {
      rmSync(outside, { force: true })
    } catch {
      /* ignore */
    }
    // 即使清单里混进了根外路径，自动来源也不得放行
    getPlannedFilesStore().addPlan([outside])
    const r = await toolRegistry.execute(
      'write',
      { path: outside, content: 'x' },
      { approved: true, approvalSource: 'auto', rootPath: TMP },
    )
    expect(r.ok).toBe(false)
    expect(r.needApproval).toBe(true)
    expect(existsSync(outside)).toBe(false)
  })

  it('无 rootPath 的 auto 来源 → 拒绝（无法核验边界时失败关闭）', async () => {
    const file = path.join(TMP, 'no-root.txt')
    const r = await toolRegistry.execute(
      'write',
      { path: file, content: 'x' },
      { approved: true, approvalSource: 'auto' },
    )
    expect(r.ok).toBe(false)
    expect(r.needApproval).toBe(true)
    expect(existsSync(file)).toBe(false)
  })

  it('未标注来源的 approved=true 按自动来源处理（旧客户端不能借省略字段绕过）', async () => {
    const stray = path.join(TMP, 'unlabeled.txt')
    getPlannedFilesStore().addPlan([path.join(TMP, 'planned.txt')])
    const r = await toolRegistry.execute(
      'write',
      { path: stray, content: 'x' },
      { approved: true, rootPath: TMP },
    )
    expect(r.ok).toBe(false)
    expect(r.needApproval).toBe(true)
    expect(existsSync(stray)).toBe(false)
  })

  it('bash 不受影响（红线：本修复只覆盖 write/edit 的文件边界）', async () => {
    const r = await toolRegistry.execute(
      'bash',
      { command: 'echo hi' },
      { approved: true, approvalSource: 'auto', rootPath: TMP },
    )
    expect(r.ok).toBe(true)
  })

  // 跨进程契约：renderer 方案确认时调 plannedFiles.addPlan(files)（ConversationPanel onPlanConfirmed），
  // standard 档随后以 approvalSource:'auto' 调 write。main 必须认可自己存储里的那份清单——
  // 否则 standard 档会在真实路径上永久卡在授权卡（自动放行失效）。
  it('契约：renderer 同步的清单 → main 认可 auto 来源（standard 档真实路径不被误拦）', async () => {
    const file = path.join(TMP, 'standard-auto.txt')
    // 模拟 ConversationPanel onPlanConfirmed：trustPath 绝对化后 addPlan
    getPlannedFilesStore().addPlan([file])
    const r = await toolRegistry.execute(
      'write',
      { path: file, content: 'x' },
      { approved: true, approvalSource: 'auto', rootPath: TMP },
    )
    expect(r.ok).toBe(true)
    expect(readFileSync(file, 'utf-8')).toBe('x')
  })
})

// 负对照记录（2026-11-30）：撤掉 decide() 中的文件边界复核 →
// 「auto 来源 write 清单外」「auto 来源 edit 清单外」「任务边界清空任务信任」三条转红。
// resetPlanApproved 仅保留给既有测试（write 规划引导路径），与本修复无关。
void resetPlanApproved
