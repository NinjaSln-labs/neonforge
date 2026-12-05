// 场景装配器（测试域 DDD §9.3——T0 基建 2/3）
// 领域故事派生的标准场景：goal-clarify → goal-confirm → plan-propose → plan-approve → execute → complete → reconcile
// 每个步骤 = 一段轮次脚本（StreamChunk[][]——按 chat 轮次占位）；测试 = compose 装配 + 断言
// 用户动作（确认按钮/发送）穿插在测试体内——mock 只按轮次号发 chunk（与旧基建时序语义一致）
import { chunk, toolCall, type StreamChunk } from './mockBridge'

// ── 组装 ─────────────────────────────────────────────────────────────────

/** 把多个旅程步骤按顺序拼成一份轮次脚本（各步骤依次占轮次） */
export function compose(...segments: StreamChunk[][][]): StreamChunk[][] {
  return segments.flat()
}

// ── 旅程步骤（各返回一段轮次脚本）──────────────────────────────────────────

/** 澄清：模型提问 + <candidates> 结构化候选（1 轮）——降级通道（S3 前文本协议；candidates 已迁移
 * ask_user——旧 helper 保留供降级断言用） */
export function goalClarify(question: string, candidates: string[]): StreamChunk[][] {
  const block = candidates.length
    ? `\n\n<candidates>\n${candidates.map((c) => `- ${c}`).join('\n')}\n</candidates>\n\n你点选或者直接回复序号都行。`
    : ''
  return [[chunk.content(`${question}${block}`), chunk.done()]]
}

/** 目标确认：模型调 propose_goal 工具（1 轮——V1.5 S3 工具契约主通道；assumptions 可选） */
export function goalConfirm(goal: string, assumptions: string[] = []): StreamChunk[][] {
  return [[toolCall.proposeGoal(goal, assumptions), chunk.done()]]
}

/** 目标确认（降级通道）：模型输出【目标确认：】文本标记（1 轮——S3 前形态；降级断言用） */
export function goalConfirmText(goal: string, assumptions: string[] = []): StreamChunk[][] {
  const block = assumptions.length
    ? `\n关键假设：\n${assumptions.map((a) => `- ${a}`).join('\n')}`
    : ''
  return [[chunk.content(`好的。【目标确认：${goal}】${block}`), chunk.done()]]
}

/** 方案提议：模型调 propose_plan 工具（1 轮——V1.5 S3 工具契约主通道；
 * files 为清单文件行（文本 helper 兼容：原「- 路径（原因）」行 → {path, reason}）；
 * _note 保留（原文本 helper 的尾部征询语——工具形态下不进 summary，summary 用固定「执行方案」）
 * P3b（ADR-024）：proposePlan 的 goal 必填——未传 goal 时 mockBridge 用 summary 兜底。 */
export function planPropose(files: string[], _note = '等你确认。'): StreamChunk[][] {
  const fileObjs = files.map((f) => {
    const m = f.match(/^(.+?)[（(]([^（）()]*)[）)]\s*$/)
    return m ? { path: m[1].trim(), reason: m[2].trim() } : { path: f.trim(), reason: '' }
  })
  return [[toolCall.proposePlan('执行方案', fileObjs), chunk.done()]]
}

/** P3b（ADR-024）：合并单卡提议——goal 折入方案卡（一次确认=目标+方案）。
 * 替代旧「goalConfirm → 确认目标 → planPropose → 确认执行」两轮两卡流程：单轮出卡、直接点「确认执行」。 */
export function mergedPlanPropose(
  goal: string,
  files: Array<{ path: string; reason: string }>,
  extra: { assumptions?: string[]; verification_plan?: string[] } = {},
): StreamChunk[][] {
  return [[toolCall.proposePlan('执行方案', files, { ...extra, goal }), chunk.done()]]
}

/** P3b：合并卡（字符串文件行形态——与 planPropose 相同的「路径（原因）」解析，供机械迁移用） */
export function mergedPlanProposeLines(
  goal: string,
  fileLines: string[],
  extra: { assumptions?: string[]; verification_plan?: string[] } = {},
): StreamChunk[][] {
  const fileObjs = fileLines.map((f) => {
    const m = f.match(/^(.+?)[（(]([^（）()]*)[）)]\s*$/)
    return m ? { path: m[1].trim(), reason: m[2].trim() } : { path: f.trim(), reason: '' }
  })
  return mergedPlanPropose(goal, fileObjs, extra)
}

/** 方案提议（降级通道）：模型输出【执行方案】文本块（1 轮——S3 前形态；降级断言用） */
export function planProposeText(files: string[], note = '等你确认。'): StreamChunk[][] {
  return [
    [
      chunk.content(`【执行方案】\n${files.map((f) => `- ${f}`).join('\n')}\n${note}`),
      chunk.done(),
    ],
  ]
}

/** 方案提议 + 批量授权请求：方案回合（等确认执行）→ 授权回合（2 轮）
 * #6 真机 2026-08-31（复验轮硬序门）：approve-files 只在确认执行后可调（sysPrompt ⑭——
 * 同轮请求属违规形态，main 侧 policy 拒绝）——场景助手同步改为两回合
 * V1.5 S3：方案回合走 propose_plan 工具（工具契约主通道） */
export function planProposeWithApproval(
  files: Array<{ path: string; reason: string }>,
): StreamChunk[][] {
  return [
    [toolCall.proposePlan('执行方案', files), chunk.done()],
    [toolCall.approveFiles('第一批', files), chunk.done()],
  ]
}

/** 执行：write 工具调用（1 轮——同一文件多次写可重复拼） */
export function executeWrite(path: string, content = 'x'): StreamChunk[][] {
  return [[toolCall.write(path, content), chunk.done()]]
}

/** 执行：bash 命令（1 轮） */
export function executeBash(command: string): StreamChunk[][] {
  return [[toolCall.bash(command), chunk.done()]]
}

/** 完成声明：模型调 report_completion 工具（1 轮——V1.5 S3 工具契约主通道；
 * text 兼容「【已达成】…验证证据/遗留问题」→ 解析为工具 args） */
export function completeClaim(text: string): StreamChunk[][] {
  const summary = text.replace(/【已达成】/g, '').trim()
  // 从文本提取验证证据行（「- 命令（结果）」）与遗留问题行
  const verification: Array<{ command: string; output?: string; passed: boolean }> = []
  const pendingQuestions: string[] = []
  let section: 'summary' | 'verification' | 'questions' = 'summary'
  for (const line of summary.split('\n')) {
    const t = line.trim()
    if (/^验证证据[:：]/.test(t)) {
      section = 'verification'
      continue
    }
    if (/^遗留问题[:：]/.test(t)) {
      section = 'questions'
      continue
    }
    if (section === 'verification') {
      const m = t.match(/^[-•]\s*(.+?)(?:[（(]([^（）()]*)[）)])?\s*$/)
      if (m) verification.push({ command: m[1].trim(), passed: true })
    } else if (section === 'questions' && /^[-•]\s*无[。.！!]?$/.test(t)) {
      // 空遗留——不入清单
    } else if (section === 'questions') {
      pendingQuestions.push(t.replace(/^[-•]\s*/, ''))
    }
  }
  return [
    [
      toolCall.reportCompletion(
        summary.split('\n')[0]?.trim() || summary,
        verification,
        pendingQuestions,
      ),
      chunk.done(),
    ],
  ]
}

// ── 夹具（demo 注入——交付对账步骤的渲染数据）─────────────────────────────

export interface DeliveryFixture {
  status: 'draft' | 'delivered' | 'closed'
  summary: string
  artifacts: string[]
  acceptance: Array<{ label: string; done: boolean }>
  nextSteps: string[]
  diffs?: Array<{ path: string; diff: string }>
}

/** 已交付包（含一个行级 diff——对账/验收场景用） */
export function deliveredPackage(pkg: Partial<DeliveryFixture> = {}): DeliveryFixture {
  return {
    status: 'delivered',
    summary: '修复了 a.txt 中的拼写错误',
    artifacts: ['a.txt'],
    acceptance: [{ label: '拼写已修正', done: false }],
    nextSteps: ['重新运行验证'],
    diffs: [
      {
        path: '/test/a.txt',
        diff: '--- a/a.txt\n+++ b/a.txt\n@@ -1,2 +1,2 @@\n-hello worl\n+hello world',
      },
    ],
    ...pkg,
  }
}

// ── 入口动作（进入工作区/从零开始/发送——旅程的标准起手式）─────────────────

import type { Page } from '@playwright/test'
import { expectVisible } from '../helpers/assertions'

/**
 * 启动页等待 + 失败诊断 + 一次重载重试。
 *
 * 根因（2026-11-15 trace 实证）：WSL/Chromium 偶发 `net::ERR_NETWORK_CHANGED`，网络栈变更事件
 * 取消进行中的模块请求（main.tsx/依赖图全部失败）→ 页面只剩 `<div id="root">`，React 从未挂载。
 * 这不是应用启动逻辑问题；重载一次即可重新拉取模块。第二次仍失败才判真实故障。
 */
async function expectStartPage(page: Page): Promise<void> {
  let lastErr: unknown
  for (let attempt = 1; attempt <= 2; attempt++) {
    const consoleErrors: string[] = []
    const onConsole = (m: { type: () => string; text: () => string }) => {
      if (m.type() === 'error') consoleErrors.push(m.text())
    }
    page.on('console', onConsole)
    try {
      await expectVisible(page.locator('.nf-start'), 20_000)
      page.off('console', onConsole)
      return
    } catch (e) {
      lastErr = e
      page.off('console', onConsole)
      const diag = await page
        .evaluate(() => {
          const b = (window as unknown as { neonforge?: { config?: { hasKey?: unknown } } })
            .neonforge
          const app = document.querySelector('.nf-app')
          return {
            href: location.href,
            title: document.title,
            appClass: app?.className ?? null,
            bodyLen: document.body.innerHTML.length,
            bodyHead: document.body.innerHTML.slice(0, 400),
            neonforge: typeof b,
            hasKey: typeof b?.config?.hasKey,
          }
        })
        .catch((err) => ({ evalError: String(err) }))
      console.warn(
        `[boot] 启动页未出现（attempt ${attempt}/2）：${JSON.stringify({
          ...diag,
          consoleErrors: consoleErrors.slice(0, 6),
        })}`,
      )
      if (attempt === 2) break
      // ERR_NETWORK_CHANGED 是瞬时网络栈事件——重载重新拉取模块（不改变应用启动语义）
      await page.waitForTimeout(300)
      await page.reload({ waitUntil: 'load', timeout: 30_000 }).catch(() => {})
    }
  }
  throw new Error('启动页未出现（重载后仍失败）', { cause: lastErr })
}

/** 导航到启动页（含 ERR_NETWORK_CHANGED 重载重试——所有 interaction 入口统一走这里）
 * 2026-11-15 审查修复：导航本身也可能被瞬时网络变更中断（page.goto reject）——原实现只覆盖
 * 「导航成功但页面未挂载」；现在 goto 失败也会重试一次，再进入启动页等待/重载诊断。 */
export async function gotoStart(page: Page): Promise<void> {
  let navErr: unknown
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      await page.goto('http://localhost:5175/')
      navErr = undefined
      break
    } catch (e) {
      navErr = e
      console.warn(`[boot] 导航到启动页失败（attempt ${attempt}/2）：${String(e)}`)
      if (attempt === 1) await page.waitForTimeout(300)
    }
  }
  if (navErr) throw new Error('导航到启动页失败（重试后仍失败）', { cause: navErr })
  await expectStartPage(page)
}

/** 打开已有项目（配合 project: 'open'） */
export async function enterWorkspace(page: Page): Promise<void> {
  await gotoStart(page)
  await page.getByRole('button', { name: '打开已有项目' }).click()
  await page.waitForSelector('.nf-chat__input textarea', { timeout: 8000 })
}

/** 从零开始（配合 project: 'none'）；text 提供时先填启动页输入框再点「从零开始」按钮
 * 注意：用按钮而非 Enter——Enter 与应用内 50ms 自动发送存在竞态（目标卡可能先于首轮流式出现，
 * 导致点击确认目标时首轮尚未完成——forceTool 断言错位；按钮路径与旧测试（根因3）一致，确定性稳定） */
export async function startFromScratch(page: Page, text?: string): Promise<void> {
  await gotoStart(page)
  if (text !== undefined) {
    await page.locator('.nf-start__input').fill(text)
    await page.getByRole('button', { name: '从零开始' }).click()
  } else {
    await page.getByRole('button', { name: '从零开始' }).click()
  }
}

/** 对话输入并发送 */
export async function sendChat(page: Page, text: string): Promise<void> {
  const input = page.locator('.nf-chat__input textarea')
  await input.fill(text)
  await input.press('Meta+Enter')
}
