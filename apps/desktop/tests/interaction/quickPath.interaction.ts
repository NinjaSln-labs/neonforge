// ADR-023 快速路径 L3：轻任务零确认卡直执行 + 执行条一键撤销 + 危险动作永远单独确认 +
// 用户自然语言覆盖（「先给我方案」）+ 谨慎档即使轻任务也走卡。
import { test, expect } from '@playwright/test'
import { installMockBridge, chunk } from './mockBridge'
import { sendChat, startFromScratch } from './scenarios'

interface Ev {
  type: string
  detail?: Record<string, unknown>
}

// 捕获领域事件（确认来源/授权/自动收口）+ changeset revert 调用
const captureInit = `
  window.__nfEvents = [];
  window.__nfRevertCalls = [];
  bridge.timeline = { log: async (e) => {
    if (e && ['task.quick_authorized','task.plan_confirmed','task.plan_rejected','task.resolution_confirmed',
              'plan.auto_confirmed','completion.quick_resolved','quick.authorization_skipped'].includes(e.type)) {
      window.__nfEvents.push({ type: e.type, detail: e.detail });
    }
  } };
  bridge.changeset = {
    list: async () => null,
    review: async () => ({ ok: true }),
    revert: async (sid) => { window.__nfRevertCalls.push(sid); return { ok: true, reverted: ['/test/result.txt'], conflicted: [] }; },
    clear: async () => {},
  };
`

test('ADR-023 轻任务：授权后 propose_plan(intent:"quick") → 零确认卡自动执行（plan 确认来源 quick）', async ({
  page,
}) => {
  const h = await installMockBridge(page, {
    project: 'none',
    manualEmit: true,
    trustMode: 'standard',
    capture: { approvalSources: true },
    extraInit: captureInit,
  })
  await startFromScratch(page)
  // 用户真实发送 = 授权创建（task.quick_authorized）
  await sendChat(page, '创建 result.txt，内容必须是 TASK-ALPHA-OK')
  await h.emit([
    chunk.tool('propose_plan', {
      summary: '新建 result.txt',
      intent: 'quick',
      goal: '创建 result.txt，内容为 TASK-ALPHA-OK',
      files: [{ path: 'result.txt', reason: '交付文件' }],
      verification_plan: ['cat result.txt'],
    }),
    chunk.done(),
  ])
  await page.waitForTimeout(1200)
  // ① 零确认卡：方案卡不出现
  await expect(page.getByRole('button', { name: '确认执行' })).toHaveCount(0)
  await expect(page.getByRole('button', { name: '确认目标' })).toHaveCount(0)
  // ② 领域事件：授权 + plan 确认（via=quick）
  const evs = (await h.readCapture<Ev[]>('__nfEvents')) ?? []
  expect(evs.some((e) => e.type === 'task.quick_authorized')).toBe(true)
  const planConfirmed = evs.find((e) => e.type === 'task.plan_confirmed')
  expect(planConfirmed?.detail?.via).toBe('quick')
  // ③ 授权消耗 → 后续 write 自动批准（来源 quick）——发送 write 后断言 approved
  await h.emit([
    chunk.tool('write', { path: 'result.txt', content: 'TASK-ALPHA-OK' }),
    chunk.done(),
  ])
  await page.waitForTimeout(800)
  const sources = await h.approvalSources()
  expect(sources.some((s) => s === 'quick')).toBe(true)
})

test('ADR-023 轻任务自动收口：证据核验通过 → 不弹「已解决」卡，执行条出现且可撤销', async ({
  page,
}) => {
  const h = await installMockBridge(page, {
    project: 'none',
    manualEmit: true,
    trustMode: 'standard',
    extraInit: captureInit,
  })
  await startFromScratch(page)
  await sendChat(page, '创建 result.txt，内容必须是 TASK-ALPHA-OK')
  await h.emit([
    chunk.tool('propose_plan', {
      summary: '新建 result.txt',
      intent: 'quick',
      goal: '创建 result.txt',
      files: [{ path: 'result.txt', reason: '交付' }],
    }),
    chunk.done(),
  ])
  await page.waitForTimeout(800)
  await h.emit([
    chunk.tool('write', { path: 'result.txt', content: 'TASK-ALPHA-OK' }),
    chunk.done(),
  ])
  await page.waitForTimeout(800)
  // 完成声明（证据是只读命令——纯逻辑核验可代跑）
  await h.emit([
    chunk.tool('report_completion', {
      summary: 'result.txt 已创建',
      verification: [{ command: 'ls result.txt', output: 'result.txt', passed: true }],
    }),
    chunk.done(),
  ])
  await page.waitForTimeout(1500)
  // ① 不弹解决卡
  await expect(page.getByRole('button', { name: '已解决' })).toHaveCount(0)
  // ② 自动收口事件
  const evs = (await h.readCapture<Ev[]>('__nfEvents')) ?? []
  expect(evs.some((e) => e.type === 'completion.quick_resolved')).toBe(true)
  const resolved = evs.find((e) => e.type === 'task.resolution_confirmed')
  expect(resolved?.detail?.via).toBe('quick')
  // ③ 执行条可见（改了文件），点撤销 → changeset revert 被调
  await expect(page.locator('.nf-quickbar')).toBeVisible({ timeout: 5000 })
  await page.locator('.nf-quickbar__undo').click()
  await page.waitForTimeout(600)
  const reverts = await h.readCapture<string[]>('__nfRevertCalls')
  expect((reverts ?? []).length).toBe(1)
  await expect(page.locator('.nf-quickbar--revoked')).toBeVisible()
})

test('ADR-023 危险动作永远单独确认：快速任务里 rm -rf 仍弹授权卡（不自动执行）', async ({
  page,
}) => {
  const h = await installMockBridge(page, {
    project: 'none',
    manualEmit: true,
    trustMode: 'standard',
    approval: 'all',
    extraInit: captureInit,
  })
  await startFromScratch(page)
  await sendChat(page, '清理旧构建目录')
  await h.emit([
    chunk.tool('propose_plan', {
      summary: '清理构建目录',
      intent: 'quick',
      goal: '清理旧构建目录',
      files: [{ path: 'build/.keep', reason: '占位' }],
    }),
    chunk.done(),
  ])
  await page.waitForTimeout(800)
  await h.emit([chunk.tool('bash', { command: 'rm -rf build' }), chunk.done()])
  await page.waitForTimeout(1000)
  // 授权卡出现（needApproval → 卡），未自动执行。
  // 2026-12-05 mock 探针实抓的缺陷回归：卡存在但「允许执行」按钮不渲染（渲染守卫读了
  // MainWorkspace 镜像 prop，快速路径自动确认只推进领域状态）——用户看到「需要你批准」却点不了。
  // 断言必须是「卡 + 按钮都在」；原写法（'.nf-toolcall--need-approval, …approve' 逗号=或）放过了该缺陷。
  await expect(page.locator('.nf-toolcall--need-approval')).toHaveCount(1, { timeout: 5000 })
  await expect(page.locator('.nf-toolcall--need-approval .nf-toolcall__approve')).toHaveCount(1, {
    timeout: 2000,
  })
  // 且方案卡不应与授权卡同屏（原 execSignal 在 pending='approval' 期间误渲染占位方案卡）
  await expect(page.getByRole('button', { name: '确认执行' })).toHaveCount(0)
})

test('ADR-023 用户覆盖：说「先给我方案」→ 不创建快速授权，轻任务也走确认卡', async ({ page }) => {
  const h = await installMockBridge(page, {
    project: 'none',
    manualEmit: true,
    trustMode: 'standard',
    extraInit: captureInit,
  })
  await startFromScratch(page)
  await sendChat(page, '先给我方案：创建 result.txt')
  await page.waitForTimeout(300)
  // 授权跳过事件（user-wants-plan）
  const evs = (await h.readCapture<Ev[]>('__nfEvents')) ?? []
  expect(evs.some((e) => e.type === 'quick.authorization_skipped')).toBe(true)
  // 无授权 → 模型先走 propose_goal（硬序门要求目标确认后才可 propose_plan）
  await h.emit([chunk.tool('propose_goal', { statement: '创建 result.txt' }), chunk.done()])
  await expect(page.getByRole('button', { name: '确认目标' })).toBeVisible({ timeout: 8000 })
  await page.getByRole('button', { name: '确认目标' }).click()
  await h.emit([
    chunk.tool('propose_plan', {
      summary: '新建 result.txt',
      intent: 'quick',
      goal: '创建 result.txt',
      files: [{ path: 'result.txt', reason: '交付' }],
    }),
    chunk.done(),
  ])
  await page.waitForTimeout(1000)
  await expect(page.getByRole('button', { name: '确认执行' })).toBeVisible({ timeout: 8000 })
})

test('ADR-023 谨慎档：strict 下轻任务不创建授权——两卡流程不变', async ({ page }) => {
  const h = await installMockBridge(page, {
    project: 'none',
    manualEmit: true,
    trustMode: 'strict',
    extraInit: captureInit,
  })
  await startFromScratch(page)
  await sendChat(page, '创建 result.txt')
  await page.waitForTimeout(300)
  const evs = (await h.readCapture<Ev[]>('__nfEvents')) ?? []
  // strict → 不创建快速授权
  expect(evs.some((e) => e.type === 'task.quick_authorized')).toBe(false)
  await h.emit([chunk.tool('propose_goal', { statement: '创建 result.txt' }), chunk.done()])
  await expect(page.getByRole('button', { name: '确认目标' })).toBeVisible({ timeout: 8000 })
  await page.getByRole('button', { name: '确认目标' }).click()
  await h.emit([
    chunk.tool('propose_plan', {
      summary: '新建 result.txt',
      intent: 'quick',
      goal: '创建 result.txt',
      files: [{ path: 'result.txt', reason: '交付' }],
    }),
    chunk.done(),
  ])
  await page.waitForTimeout(1000)
  await expect(page.getByRole('button', { name: '确认执行' })).toBeVisible({ timeout: 8000 })
})

test('P3a（ADR-024）：快速路径新任务自动确认 → 原子边界同步（resetTaskPlan 而非仅 addPlan）', async ({
  page,
}) => {
  // 修复前：autoConfirmPlanQuick 只做 syncPlanMirror + addPlan —— 上一任务的 plannedFiles
  // 与 taskTrust 跨任务残留（resolution 后再跑轻任务时旧文件仍在清单内，写门放行范围错误）。
  // 修复后：isNewTask 判定为真 → 走 plannedFiles.resetTaskPlan（原子替换）+ onTaskBoundary。
  const h = await installMockBridge(page, {
    project: 'none',
    manualEmit: true,
    trustMode: 'standard',
    extraInit: captureInit,
  })
  await startFromScratch(page)
  await sendChat(page, '创建 result.txt，内容必须是 TASK-ALPHA-OK')
  await h.emit([
    chunk.tool('propose_plan', {
      summary: '新建 result.txt',
      intent: 'quick',
      goal: '创建 result.txt',
      files: [{ path: 'result.txt', reason: '交付' }],
    }),
    chunk.done(),
  ])
  await page.waitForTimeout(1200)
  // 首任务即新任务边界：原子通道被调用一次，携带方案清单
  const calls =
    (await h.readCapture<Array<{ op: string; files?: string[] }>>('__nfPlannedCalls')) ?? []
  const resetCalls = calls.filter((c) => c.op === 'resetTaskPlan')
  expect(resetCalls.length).toBe(1)
  expect(resetCalls[0]?.files?.[0]).toContain('result.txt')
})
