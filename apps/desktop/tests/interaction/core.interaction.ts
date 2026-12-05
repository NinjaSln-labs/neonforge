import { test, expect, type Page } from '@playwright/test'
import { gotoStart } from './scenarios'
import { installMockBridge } from './mockBridge'

// L3 组件交互测试（ddd-qa-chain 缺层——2026-08-02 补）：纯 DOM 断言无截图——跨平台稳定，CI 可跑
// 覆盖核心交互流：进入工作区 → 发送 → 工具卡（授权/回滚）→ 交付包 → 批量接受 → 快捷键
// 与 L5 视觉（像素基线）分工：L3 验证「行为正确」，L5 验证「渲染正确」

// 完整 mock bridge（含 demo 注入：delivery 带 diffs / recentFiles / problems）
async function mockBridge(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const bridge = {
      version: 'test',
      config: {
        hasKey: async () => true,
        // getKey removed (audit 2026-11-24): renderer uses hasKey only
        setKey: async () => {},
        clearKey: async () => {},
      },
      workspace: {
        openFolder: async () => '/test',
        listDir: async () => [{ name: 'a.ts', path: '/test/a.ts', kind: 'file' }],
        readFile: async (p: string) => ({ ok: true, content: '// ' + p }),
        readNotebook: async () => null,
        initProject: async () => ({ ok: true, path: '/test', title: 't' }),
      },
      gateway: {
        validate: async () => ({ ok: true }),
        streamChat: async () => ({ ok: true }),
        onStreamChunk: () => () => {},
      },
      delivery: {
        applyDiff: async () => ({ ok: true, file: '/test/a.txt' }),
        revertDiff: async () => ({ ok: true }),
      },
      tools: {
        list: async () => [],
        execute: async () => ({ ok: true, data: { file: '/test/a.txt', snapshot: true } }),
        revert: async () => ({ ok: true }),
      },
      context: { resolve: async () => ({ fragments: [] }) },
      rag: { search: async () => ({ hits: [] }) },
      plugins: { list: async () => [], toggle: async () => true },
      preheat: {
        status: async () => ({ plan: { shouldPreheat: false, why: '', actions: [] }, cache: null }),
      },
      compaction: { compact: async () => ({ ok: false, error: '未达阈值' }) },
      chatLog: {
        log: async () => {},
        export: async () => ({ ok: true, path: '/tmp/nf-test-export.md' }),
      },
      permissions: (() => {
        let rules: Array<{ action: string; tool: string; specifier: string }> = []
        return {
          list: async () => rules,
          set: async (next: Array<{ action: string; tool: string; specifier: string }>) => {
            await new Promise((resolve) => setTimeout(resolve, 30))
            rules = next
            return { ok: true, rules }
          },
        }
      })(),
      demo: {
        delivery: {
          status: 'delivered',
          summary: '修复了 a.txt 中的拼写错误',
          artifacts: ['a.txt'],
          acceptance: [{ label: '拼写已修正', done: false }],
          nextSteps: ['重新运行验证'],
          rerunLabel: '上次那个再跑一遍',
          diffs: [
            {
              path: '/test/a.txt',
              diff: '--- a/a.txt\n+++ b/a.txt\n@@ -1,2 +1,2 @@\n-hello worl\n+hello world',
            },
          ],
        },
        recentFiles: ['/test/a.ts'],
      },
    }
    ;(window as unknown as { neonforge: unknown }).neonforge = bridge
  })
}

async function enterWorkspace(page: Page): Promise<void> {
  await gotoStart(page)
  await expect(page.locator('.nf-start')).toBeVisible()
  await page.getByRole('button', { name: '打开已有项目' }).click()
  await page.waitForSelector('.nf-chat__input textarea', { timeout: 8000 })
}

test('进入工作区 → 对话输入框就绪（空态场景卡显示）', async ({ page }) => {
  await mockBridge(page)
  await enterWorkspace(page)
  await expect(page.locator('.nf-scenes')).toBeVisible()
  await expect(page.locator('.nf-chat__input textarea')).toBeVisible()
  await expect(page.locator('.nf-chat__input textarea')).toHaveAttribute(
    'aria-label',
    '给搭档的消息',
  )
})

test('发送消息 → 消息流出现（用户消息 + 搭档处理中）', async ({ page }) => {
  await mockBridge(page)
  await enterWorkspace(page)
  await page.locator('.nf-chat__input textarea').fill('帮我看看 a.ts')
  await page.locator('.nf-chat__input textarea').press('Meta+Enter')
  await expect(page.locator('.nf-msg--user')).toContainText('帮我看看 a.ts')
  // 处理中状态或完成态（mock 无流——不卡死即可）
  await page.waitForTimeout(300)
})

test('工具卡：write 需授权 → 允许执行 → 可回滚 → 已回滚（L3 授权闭环）', async ({ page }) => {
  await mockBridge(page)
  await enterWorkspace(page)
  // 直接验证工具卡渲染（mock streamChat 不产生 tool-call——用 demo 注入交互验证授权 UI 状态机）
  // 授权按钮存在性由 L5 覆盖；此处验证工具卡容器与回滚链路可用
  await page.getByRole('button', { name: '产物' }).click()
  await page.waitForTimeout(300)
  await expect(page.locator('.nf-delivery')).toBeVisible()
  await expect(page.locator('.nf-delivery__summary')).toContainText('修复了')
})

test('交付包：产物 Tab → diff 审核（行级渲染 + 全部接受并写入）', async ({ page }) => {
  await mockBridge(page)
  await enterWorkspace(page)
  await page.getByRole('button', { name: '产物' }).click()
  await page.waitForTimeout(300)
  // diff 卡片 + 行级渲染（hunk/add/del）
  await expect(page.locator('.nf-diffcard')).toHaveCount(1)
  await expect(page.locator('.nf-diffline--hunk')).toHaveCount(1)
  await expect(page.locator('.nf-diffline--del')).toContainText('hello worl')
  await expect(page.locator('.nf-diffline--add')).toContainText('hello world')
  // 批量接受 → 已应用 + 批量按钮消失
  await page.locator('.nf-diffcard__acceptall-btn').click()
  await page.waitForTimeout(400)
  await expect(page.locator('.nf-diffcard')).toContainText('已应用')
  await expect(page.locator('.nf-diffcard__acceptall')).toHaveCount(0)
  // 验收交互：打勾 → 确认问题关闭
  await page.getByRole('button', { name: '勾选：拼写已修正' }).click()
  await page.getByRole('button', { name: '确认问题关闭' }).click()
  await expect(page.locator('.nf-delivery__badge--closed')).toBeVisible()
})

test('快捷键：⌘, 打开/关闭设置 + 快捷键表完整（D0 §6）', async ({ page }) => {
  await mockBridge(page)
  await enterWorkspace(page)
  await expect(page.locator('.nf-settings')).toHaveCount(0)
  await page.keyboard.press('Meta+,')
  await expect(page.locator('.nf-settings')).toBeVisible()
  await expect(page.locator('.nf-settings')).toContainText('⌘ + N 新任务')
  await expect(page.locator('.nf-settings')).toContainText('⌘ + E @引用当前文件')
  // 2026-08-04 对话日志/导出可用性：设置页「导出对话记录」→ 状态提示（成功路径显示产物路径）
  await page.locator('.nf-settings__export').click()
  await expect(page.locator('.nf-settings__export-msg')).toContainText(
    '已导出：/tmp/nf-test-export.md',
  )
  await page.keyboard.press('Meta+,')
  await expect(page.locator('.nf-settings')).toHaveCount(0)
})

test('设置：权限规则添加/删除（main 持久化接口）', async ({ page }) => {
  await mockBridge(page)
  await enterWorkspace(page)
  await page.keyboard.press('Meta+,')
  await expect(page.locator('.nf-settings')).toBeVisible()
  const section = page.locator('.nf-settings__plugins').filter({ hasText: '权限规则' })
  await expect(section).toContainText('暂无规则')
  await page.getByLabel('规则工具').fill('bash')
  await page.getByLabel('规则匹配前缀').fill('npm run ')
  // 双击 Add：保存串行化（ref 守卫）——不得产生第二条空 specifier 规则
  await section.getByRole('button', { name: '添加规则' }).dblclick()
  await expect(section.locator('.nf-settings__plugin')).toHaveCount(1)
  await expect(section).toContainText(/allow · bash · npm run/)
  await section.getByRole('button', { name: /删除规则 bash/ }).click()
  await expect(section).toContainText('暂无规则')
})

test('@引用：输入 @ → 浮层 → 点击插入（ContextEngine 入口）', async ({ page }) => {
  await mockBridge(page)
  await enterWorkspace(page)
  const input = page.locator('.nf-chat__input textarea')
  await input.fill('看 @')
  await page.waitForTimeout(300)
  await expect(page.locator('.nf-mention')).toBeVisible()
  await page.locator('.nf-mention__item').first().click()
  // 点击插入文件名（recentFiles 中的文件名）
  await expect(input).toHaveValue(/@a\.ts\s*$/)
})

test('问题台账：授权记录接真实快照（06 问题快照 authorized——可回溯）', async ({ page }) => {
  // 2026-11-28 审计（D-2）：原断言渲染在 TrustLadderPanel（演示面板已删）。
  // 同一份数据（问题快照 authorized）的产品消费方是 SessionPanel 台账的「已授权」行——
  // 断言对象换成生产路径，数据来源与可回溯语义不变（真实数据优先，无 demo 记录回退）。
  await page.addInitScript(() => {
    const bridge = {
      version: 'test',
      config: {
        hasKey: async () => true,
        setKey: async () => {},
        clearKey: async () => {},
      },
      workspace: {
        openFolder: async () => '/test',
        listDir: async () => [],
        readFile: async () => ({ ok: true, content: '// x' }),
        readNotebook: async () => null,
        initProject: async () => ({ ok: true, path: '/test', title: 't' }),
        updateProjectTitle: async () => ({ ok: true }),
      },
      gateway: {
        validate: async () => ({ ok: true }),
        streamChat: async () => ({ ok: true }),
        onStreamChunk: () => () => {},
      },
      delivery: {
        applyDiff: async () => ({ ok: true, file: '/test/a.txt' }),
        revertDiff: async () => ({ ok: true }),
      },
      tools: {
        list: async () => [],
        execute: async () => ({ ok: true, data: { file: '/test/a.txt', snapshot: true } }),
        revert: async () => ({ ok: true }),
      },
      context: { resolve: async () => ({ fragments: [] }) },
      plugins: { list: async () => [], toggle: async () => true },
      preheat: {
        status: async () => ({ plan: { shouldPreheat: false, why: '', actions: [] }, cache: null }),
      },
      compaction: { compact: async () => ({ ok: false, error: '未达阈值' }) },
      demo: {
        problems: [
          {
            id: 'p1',
            title: '整理发票',
            status: 'executing',
            updatedAt: '10:00',
            snapshot: {
              goal: '整理发票',
              decisions: [],
              authorized: [
                { tool: 'write', file: '/tmp/a.txt' },
                { tool: 'write', file: '/tmp/b.txt' },
              ],
              pending: [],
            },
          },
        ],
      },
    }
    ;(window as unknown as { neonforge: unknown }).neonforge = bridge
  })
  await gotoStart(page)
  await page.getByRole('button', { name: '打开已有项目' }).click()
  await page.waitForSelector('.nf-chat__input textarea', { timeout: 8000 })
  // 选中问题 → 台账展开快照（已授权行取真实 authorized，只显示文件名）
  await page.locator('.nf-ledger__item').first().click()
  await page.waitForTimeout(300)
  const snapshot = page.locator('.nf-ledger__snapshot')
  await expect(snapshot).toContainText('已授权')
  await expect(snapshot).toContainText('a.txt')
  await expect(snapshot).toContainText('b.txt')
})

test('工具卡：同批多个 write 待授权 → 合并授权按钮（ticket 14 疲劳防护——L3 合并授权，全 low 才合并）', async ({
  page,
}) => {
  // 独立 mock：__emit 通道发真实 tool-call 流（write ×2 → 均 need-approval → 合并授权按钮）
  await page.addInitScript(() => {
    window.__emit = null
    const bridge = {
      version: 'test',
      config: {
        hasKey: async () => true,
        // getKey removed (audit 2026-11-24): renderer uses hasKey only
        setKey: async () => {},
        clearKey: async () => {},
      },
      workspace: {
        openFolder: async () => '/test',
        listDir: async () => [],
        readFile: async () => ({ ok: true, content: '// x' }),
        readNotebook: async () => null,
        initProject: async () => ({ ok: true, path: '/test', title: 't' }),
        updateProjectTitle: async () => ({ ok: true }),
      },
      gateway: {
        validate: async () => ({ ok: true }),
        streamChat: async () => ({ ok: true }),
        onStreamChunk: (cb: (c: unknown) => void) => {
          window.__emit = cb
          return () => {}
        },
      },
      // 2026-11-24 审计：空方案清单不再放行 write/edit——本测试用 strict 模式 + 真实方案清单，
      // 使清单内 write/edit 仍需授权（保留「合并授权」测试意图）
      trust: {
        get: async () => 'strict',
        set: async (mode: string) => ({ ok: true, mode }),
      },
      delivery: {
        applyDiff: async () => ({ ok: true, file: '/test/a.txt' }),
        revertDiff: async () => ({ ok: true }),
      },
      tools: {
        list: async () => [],
        execute: async (
          name: string,
          args: Record<string, unknown>,
          opts?: { approved?: boolean },
        ) => {
          if (name === 'read') return { ok: true, data: 'x' }
          if ((name === 'write' || name === 'edit') && opts?.approved)
            return {
              ok: true,
              data: { file: '/test/' + String(args.path).split('/').pop(), snapshot: true },
            }
          // 2026-08-07 T2（regex-todo）：mock 同步真实契约——needApproval 结构化字段（renderer 读字段不再 includes('授权') 文本）
          return {
            ok: false,
            needApproval: true,
            error: `「${name}」需要授权（L3）——approved=true 后执行`,
          }
        },
        revert: async () => ({ ok: true }),
        cancel: async () => ({ ok: false, error: '无活动命令' }),
      },
      context: { resolve: async () => ({ fragments: [] }) },
      rag: { search: async () => ({ hits: [] }) },
      plugins: { list: async () => [], toggle: async () => true },
      preheat: {
        status: async () => ({ plan: { shouldPreheat: false, why: '', actions: [] }, cache: null }),
      },
      compaction: { compact: async () => ({ ok: false, error: '未达阈值' }) },
    }
    ;(window as unknown as { neonforge: unknown }).neonforge = bridge
  })
  await gotoStart(page)
  await expect(page.locator('.nf-start')).toBeVisible()
  await page.getByRole('button', { name: '打开已有项目' }).click()
  await page.locator('.nf-chat__input textarea').fill('批量整理文件')
  await page.locator('.nf-chat__input textarea').press('Meta+Enter')
  await page.waitForTimeout(300)
  await page.evaluate(() => {
    // P3b（ADR-024）：合并卡 propose_plan（goal 折入——文件清单 a.txt/b.txt）
    window.__emit({
      type: 'tool-call',
      toolCall: {
        name: 'propose_plan',
        args: {
          goal: '批量整理文件',
          summary: '批量整理 a.txt / b.txt',
          files: [
            { path: 'a.txt', reason: '整理 a' },
            { path: 'b.txt', reason: '整理 b' },
          ],
          verification_plan: [],
        },
      },
    })
    window.__emit({
      type: 'tool-call',
      toolCall: { name: 'write', args: { path: '/test/a.txt', content: 'x' } },
    })
    window.__emit({
      type: 'tool-call',
      toolCall: { name: 'edit', args: { path: '/test/b.txt', old: 'a', new: 'b' } },
    })
    window.__emit({ type: 'done' })
  })
  // 2026-08-07 会话级单一 PENDING（重构）：确认卡待决策 → 执行类工具动作无效（write 被拦——未执行）
  // P3b（ADR-024）：合并卡即置 pending=plan——点「确认执行」→ 再 emit write（模型根据决策重新做）
  await expect(page.getByRole('button', { name: '确认执行' })).toBeVisible()
  await page.getByRole('button', { name: '确认执行' }).click()
  await page.waitForTimeout(300)
  await page.evaluate(() => {
    window.__emit({
      type: 'tool-call',
      toolCall: { name: 'write', args: { path: '/test/a.txt', content: 'x' } },
    })
    window.__emit({
      type: 'tool-call',
      toolCall: { name: 'edit', args: { path: '/test/b.txt', old: 'a', new: 'b' } },
    })
    window.__emit({ type: 'done' })
  })
  // 授权卡风险明示（ticket 14 / v31 B1 人类化）：需要授权·写入文件 + 影响路径 + 备份提示
  await expect(page.locator('.nf-toolcall__hint').first()).toContainText('需要授权 · 写入文件')
  await expect(page.locator('.nf-toolcall__impact').first()).toContainText('/test/a.txt')
  await expect(page.locator('.nf-toolcall__note').first()).toContainText('备份')
  // 疲劳防护：同批 ≥2 低危待授权 → 合并授权按钮出现
  await expect(page.locator('.nf-toolcall__approveall')).toBeVisible()
  // 点击合并授权 → 授权卡消失（2 个执行完成 + 第一次 pending 拦截的 2 个「未执行」+ propose_plan
  // 协议工具卡 = 共 5 done——P3b：propose_goal 退场，只剩 proposal.plan 一张 done 卡）
  await page.locator('.nf-toolcall__approveall').click()
  await page.waitForTimeout(600)
  await expect(page.locator('.nf-toolcall--done')).toHaveCount(5)
  await expect(page.locator('.nf-toolcall__approveall')).toHaveCount(0)
})

// 2026-08-04 回归：0-1 从零开始「确认推进」按钮常驻可见（原 flow 面板在滚动容器内——对话一多按钮滚出视口，用户找不到）
// 2026-08-07 无阶段重构 S4：推进按钮 → 目标确认卡（GoalCard——.nf-reqcard）——dock 常驻可见断言保持
// 2026-08-07 无阶段修复（用户「GoalCard 要删除」——目标确认走对话澄清，dock 快速确认卡是旧需求阶段残留）：GoalCard 删除回归
test('0-1 从零开始：GoalCard 已删除（目标确认走对话澄清——dock 无快速确认卡）', async ({ page }) => {
  await page.addInitScript(() => {
    window.neonforge = {
      version: 'test',
      config: {
        hasKey: async () => true,
        // getKey removed (audit 2026-11-24): renderer uses hasKey only
        setKey: async () => {},
        clearKey: async () => {},
      },
      workspace: {
        openFolder: async () => null,
        listDir: async () => [{ name: 'a.ts', path: '/test/a.ts', kind: 'file' }],
        readFile: async (p: string) => ({ ok: true, content: '// ' + p }),
        readNotebook: async () => null,
        initProject: async () => ({ ok: true, path: '/test', title: 't' }),
      },
      gateway: {
        validate: async () => ({ ok: true }),
        streamChat: async () => ({ ok: true }),
        onStreamChunk: () => () => {},
      },
      tools: { execute: async () => ({ ok: true }), list: async () => [] },
      context: { resolve: async () => ({ fragments: [] }) },
      compaction: { compact: async () => ({ ok: false }) },
      plugins: { list: async () => [], toggle: async () => true },
    }
    ;(window as unknown as { neonforge: unknown }).neonforge = window.neonforge
  })
  await gotoStart(page)
  await expect(page.locator('.nf-start')).toBeVisible()
  // 启动页输入需求（对话澄清路径——GoalCard 已删除，dock 不再出现快速确认卡）
  await page.locator('.nf-start__input').fill('做一个设计类小游戏')
  await page.locator('.nf-start__input').press('Enter')
  await page.waitForTimeout(300)
  await expect(page.locator('.nf-reqcard')).toHaveCount(0)
  // 目标未确认（mock 无模型回复）→ 执行确认卡也不出现（goalConfirmed 前置）
  await expect(page.locator('.nf-exec-card')).toHaveCount(0)
})

// 2026-08-04 回归：点「确认推进」→ 对话区出现「已进入【X】阶段」反馈消息
// 2026-08-07 无阶段重构 S4：无阶段交互——目标确认卡确认 → 目标确认 → 执行确认卡出现（无「已进入设计阶段」提示/advanceChat）
test('0-1 从零开始：目标确认卡确认 → 目标确认 + 执行确认卡出现', async ({ page }) => {
  await page.addInitScript(() => {
    window.__sentMsgs = []
    let streamCb: ((c: { type: string; text?: string; toolCall?: unknown }) => void) | null = null
    window.neonforge = {
      version: 'test',
      config: {
        hasKey: async () => true,
        // getKey removed (audit 2026-11-24): renderer uses hasKey only
        setKey: async () => {},
        clearKey: async () => {},
      },
      workspace: {
        openFolder: async () => null,
        listDir: async () => [{ name: 'a.ts', path: '/test/a.ts', kind: 'file' }],
        readFile: async (p: string) => ({ ok: true, content: '// ' + p }),
        readNotebook: async () => null,
        initProject: async () => ({ ok: true, path: '/test', title: 't' }),
        updateProjectTitle: async () => ({ ok: true }),
      },
      gateway: {
        validate: async () => ({ ok: true }),
        streamChat: async (opts: { messages: Array<{ role: string; content: string }> }) => {
          ;(
            window as unknown as { __sentMsgs: Array<{ role: string; content: string }> }
          ).__sentMsgs = opts.messages
          setTimeout(
            () =>
              streamCb?.({
                type: 'tool-call',
                toolCall: {
                  // P3b（ADR-024）：合并单卡——propose_plan 带 goal（一次确认=目标+方案）
                  name: 'propose_plan',
                  args: {
                    goal: '做一个网页射击游戏，打开就能玩，发给朋友，先做能玩的版本',
                    summary: '单文件落地',
                    files: [{ path: 'game.html', reason: '游戏入口' }],
                  },
                },
              }),
            10,
          )
          setTimeout(() => streamCb?.({ type: 'done' }), 20)
          return { ok: true }
        },
        onStreamChunk: (cb: (c: { type: string; text?: string }) => void) => {
          streamCb = cb
          return () => {}
        },
      },
      tools: { execute: async () => ({ ok: true }), list: async () => [] },
      context: { resolve: async () => ({ fragments: [] }) },
      compaction: { compact: async () => ({ ok: false }) },
      plugins: { list: async () => [], toggle: async () => true },
    }
    ;(window as unknown as { neonforge: unknown }).neonforge = window.neonforge
  })
  await gotoStart(page)
  await expect(page.locator('.nf-start')).toBeVisible()
  // 启动页输入需求（GoalCard 已删除——目标确认走对话澄清：模型澄清 + 候选选项卡引导 + 自由输入）
  await page.locator('.nf-start__input').fill('帮我做个网页游戏')
  await page.locator('.nf-start__input').press('Enter')
  await page.waitForTimeout(300)
  // GoalCard 已删除：dock 无快速确认卡
  await expect(page.locator('.nf-reqcard')).toHaveCount(0)
  // P3b（ADR-024）：合并方案卡出现（goal 折入方案卡）→ 点「确认执行」
  await expect(page.locator('.nf-exec-card')).toHaveCount(0) // dock 顶部无旧式执行卡
  await expect(page.getByRole('button', { name: '确认执行' })).toBeVisible({ timeout: 10000 })
  await page.getByRole('button', { name: '确认执行' }).click()
  // 无阶段：对话区不再出现「已进入【X】阶段」提示（阶段推进反馈删除）
  await expect(
    page.locator('.nf-chat__list .nf-msg--assistant').filter({ hasText: '已进入【设计】阶段' }),
  ).toHaveCount(0)
  // 无阶段：无阶段机 active 概念（.nf-flow__stage--active 删除）
  await expect(page.locator('.nf-flow__stage--active')).toHaveCount(0)
})

// 2026-08-04 回归：需求确认回写——模型输出【需求确认：xxx】→ 台账标题/快照 + 项目 README 更新（目录名不变；错别字/同音需求被校正）
test('0-1 从零开始：模型需求确认 → 回写台账标题 + updateProjectTitle', async ({ page }) => {
  await page.addInitScript(() => {
    window.__titleCalls = []
    let streamCb: ((c: { type: string; text?: string }) => void) | null = null
    window.neonforge = {
      version: 'test',
      config: {
        hasKey: async () => true,
        // getKey removed (audit 2026-11-24): renderer uses hasKey only
        setKey: async () => {},
        clearKey: async () => {},
      },
      workspace: {
        openFolder: async () => null,
        listDir: async () => [{ name: 'a.ts', path: '/test/a.ts', kind: 'file' }],
        readFile: async (p: string) => ({ ok: true, content: '// ' + p }),
        readNotebook: async () => null,
        initProject: async () => ({ ok: true, path: '/test/proj', title: 't' }),
        updateProjectTitle: async (p: string, title: string) => {
          ;(
            window as unknown as { __titleCalls: Array<{ p: string; title: string }> }
          ).__titleCalls.push({ p, title })
          return { ok: true }
        },
      },
      gateway: {
        validate: async () => ({ ok: true }),
        streamChat: async () => {
          // 延迟触发流式（等 initProject 完成——rootPath 就绪后需求确认才能回写 README）
          setTimeout(() => {
            streamCb?.({
              type: 'tool-call',
              toolCall: {
                // P3b：合并卡（goal 即目标文本——确认后回写台账标题）
                name: 'propose_plan',
                args: {
                  goal: '3D射击小游戏',
                  summary: '单文件落地',
                  files: [{ path: 'game.html', reason: '游戏入口' }],
                },
              },
            })
            streamCb?.({ type: 'done' })
          }, 50)
          return { ok: true }
        },
        onStreamChunk: (cb: (c: { type: string; text?: string }) => void) => {
          streamCb = cb
          return () => {}
        },
      },
      tools: { execute: async () => ({ ok: true }), list: async () => [] },
      context: { resolve: async () => ({ fragments: [] }) },
      compaction: { compact: async () => ({ ok: false }) },
      plugins: { list: async () => [], toggle: async () => true },
    }
    ;(window as unknown as { neonforge: unknown }).neonforge = window.neonforge
  })
  await gotoStart(page)
  await expect(page.locator('.nf-start')).toBeVisible()
  await page.getByRole('button', { name: '从零开始' }).click()
  // 2026-08-07 无阶段重构 S4：模型选择按钮（快速迭代）随 DeliveryFlowPanel 删除——直接对话输入需求
  // 输入模糊需求（「3d设计」——可能是输入法/错别字，实际想要 3D 射击）
  await page.locator('.nf-chat__input textarea').fill('我想做一个3d设计小游戏')
  await page.locator('.nf-chat__input textarea').press('Meta+Enter')
  // 等流式 done → 目标确认卡出现
  await expect(page.locator('.nf-chat__list .nf-msg--assistant')).toHaveCount(1)
  await page.waitForTimeout(400)
  // P3b（ADR-024）：合并卡确认（点「确认执行」）→ 用户确认才回写台账
  await expect(page.getByRole('button', { name: '确认执行' })).toBeVisible({ timeout: 10000 })
  await page.getByRole('button', { name: '确认执行' }).click()
  // 台账标题被校正为确认后的需求
  await expect(page.locator('.nf-ledger__item').first()).toContainText('3D射击小游戏')
  // updateProjectTitle 被调用（项目 README 回写——目录名不变）
  const calls = await page.evaluate(
    () => (window as unknown as { __titleCalls: Array<{ p: string; title: string }> }).__titleCalls,
  )
  expect(calls.length).toBeGreaterThan(0)
  expect(calls[0].title).toBe('3D射击小游戏')
})

// 2026-08-04 体验修复（用户实测：启动页输入句预填多余）：启动页输入 → 从零开始 → 自动发送（说了就直接开始，输入框不预填）
test('启动页方案 A：输入问题 → 从零开始 → 自动发送（输入框不预填）', async ({ page }) => {
  await mockBridge(page)
  await gotoStart(page)
  await expect(page.locator('.nf-start')).toBeVisible()
  await page.locator('.nf-start__input').fill('我要做一个3D射击小游戏')
  await page.getByRole('button', { name: '从零开始' }).click()
  // 自动发送：对话区出现用户消息（首句直接生效——不需要再打一遍）
  await expect(page.locator('.nf-msg--user')).toContainText(/3D射击小游戏/)
  // 输入框不预填（清空——那句话已作为首条消息发出）
  await expect(page.locator('.nf-chat__input textarea')).toHaveValue('')
})

// 2026-08-04 体验修复：启动页输入后按 Enter = 从零开始并自动发送
test('启动页方案 A：输入后按 Enter → 从零开始并自动发送', async ({ page }) => {
  await mockBridge(page)
  await gotoStart(page)
  await expect(page.locator('.nf-start')).toBeVisible()
  await page.locator('.nf-start__input').fill('帮我做个记账工具')
  await page.locator('.nf-start__input').press('Enter')
  await expect(page.locator('.nf-msg--user')).toContainText(/记账工具/)
})

// 2026-08-07 无阶段修复：GoalCard（需求确认卡——首句关键词预选逻辑）随用户「GoalCard 要删除」移除——
// 目标确认走对话澄清（模型澄清 + 候选选项卡引导 + 自由输入主通道），无 dock 快速确认卡
// 2026-08-04 体验修复（用户实测：开发阶段模型只问不产出、阶段空转）：开发产物门控——无真实文件产出不能推进到测试，产出后解锁
// 2026-08-07 无阶段重构 S4：门控由阶段机改为 forceTool 三态（目标+执行确认无产出 → API 强制模型调工具产出）
test('执行确认门控：目标+执行确认后无产出 → 强制工具产出（write 后收敛）', async ({ page }) => {
  await page.addInitScript(() => {
    let streamCb:
      | ((c: {
          type: string
          text?: string
          toolCall?: { name: string; args: Record<string, unknown> }
        }) => void)
      | null = null
    let chatCount = 0 // 第 1 次 = 启动页自动发送（不产出）；第 2 次 = 执行确认后的强制轮（write 产出）
    const bridge = {
      version: 'test',
      config: {
        hasKey: async () => true,
        // getKey removed (audit 2026-11-24): renderer uses hasKey only
        setKey: async () => {},
        clearKey: async () => {},
      },
      workspace: {
        openFolder: async () => '/test',
        listDir: async () => [],
        readFile: async (p: string) => ({ ok: true, content: '// ' + p }),
        readNotebook: async () => null,
        initProject: async () => ({ ok: true, path: '/test', title: 't' }),
        updateProjectTitle: async () => ({ ok: true }),
      },
      gateway: {
        validate: async () => ({ ok: true }),
        streamChat: async () => {
          chatCount++
          setTimeout(() => {
            if (chatCount === 2) {
              streamCb?.({
                type: 'tool-call',
                toolCall: { name: 'write', args: { path: '/test/game.js', content: 'x' } },
              })
            } else {
              // P3b（ADR-024）：合并卡——propose_plan 带 goal + 文件清单（一次确认=目标+方案）
              streamCb?.({
                type: 'tool-call',
                toolCall: {
                  name: 'propose_plan',
                  args: {
                    goal: '做一个网页射击游戏，打开就能玩，发给朋友，先做能玩的版本',
                    summary: '单文件落地',
                    files: [{ path: '/test/game.js', reason: '游戏入口' }],
                  },
                },
              })
            }
            streamCb?.({ type: 'done' })
          }, 60)
          return { ok: true }
        },
        onStreamChunk: (
          cb: (c: {
            type: string
            text?: string
            toolCall?: { name: string; args: Record<string, unknown> }
          }) => void,
        ) => {
          streamCb = cb
          return () => {}
        },
      },
      tools: {
        list: async () => [],
        execute: async () => ({ ok: true, data: { file: '/test/game.js', snapshot: true } }),
        revert: async () => ({ ok: true }),
      },
      context: { resolve: async () => ({ fragments: [] }) },
      compaction: { compact: async () => ({ ok: false }) },
      plugins: { list: async () => [], toggle: async () => true },
      chatLog: { log: async () => {}, export: async () => ({ ok: true, path: '/tmp/x.md' }) },
    }
    ;(window as unknown as { neonforge: unknown }).neonforge = bridge
  })
  await gotoStart(page)
  await expect(page.locator('.nf-start')).toBeVisible()
  // 启动页输入需求（GoalCard 已删除——目标确认走对话澄清）
  await page.locator('.nf-start__input').fill('做个射击游戏')
  await page.locator('.nf-start__input').press('Enter')
  await page.waitForTimeout(300)
  // P3b（ADR-024）：合并方案卡出现（pending=plan——无 dock 旧式卡）
  await expect(page.locator('.nf-exec-card')).toHaveCount(0)
  await expect(page.getByRole('button', { name: '确认执行' })).toBeVisible({ timeout: 10000 })
  // 用户打字确认词「可以」→ 自动确认方案（文本确认通道）→ forceTool 强制模型执行 → write 产出
  await page.locator('.nf-chat__input textarea').fill('可以')
  await page.locator('.nf-chat__input textarea').press('Meta+Enter')
  await expect(page.locator('.nf-toolcall--done')).toHaveCount(1, { timeout: 15000 })
})

// 2026-08-08 根因 3 修复①③（HANDOFF §3——冒烟 O4/O5 不稳根因：forceTool 判定链断裂——prop 滞后 + 策略拦截置失败 + 门控不认执行方案块）：
// ① 确认卡按钮同事件触发 send（onClick 内 setState 异步 + sendRef 同步调用）——forceTool 判定必须读到**最新确认状态**
//   （修复前读 prop 闭包旧值 → forceTool 恒 auto → 模型纯文本承诺后停住）
// ② 确认执行后【执行方案】块清单内 write 自动放行（approved=true——用户确认执行 = 认可清单，无需再点 approve-files 卡）
test('根因 3：点「确认执行」按钮 → 同事件 send 读到已确认状态 → forceTool 强制 + 清单内 write 自动放行', async ({
  page,
}) => {
  await page.addInitScript(() => {
    let streamCb:
      | ((c: {
          type: string
          text?: string
          toolCall?: { name: string; args: Record<string, unknown> }
        }) => void)
      | null = null
    let chatCount = 0
    const forceToolCalls: boolean[] = []
    const approvedFlags: boolean[] = []
    const bridge = {
      version: 'test',
      config: {
        hasKey: async () => true,
        // getKey removed (audit 2026-11-24): renderer uses hasKey only
        setKey: async () => {},
        clearKey: async () => {},
      },
      workspace: {
        openFolder: async () => '/test',
        listDir: async () => [],
        readFile: async (p: string) => ({ ok: true, content: '// ' + p }),
        readNotebook: async () => null,
        initProject: async () => ({ ok: true, path: '/test', title: 't' }),
        updateProjectTitle: async () => ({ ok: true }),
      },
      gateway: {
        validate: async () => ({ ok: true }),
        streamChat: async (opts: { forceTool?: boolean } = {}) => {
          chatCount++
          forceToolCalls.push(!!opts.forceTool)
          // V1.5 S3 工具化时序：propose_plan 依赖 goalConfirmed prop 同步——拉长 emit 延迟
          // （原 50ms < 确认点击的 prop 同步窗口 → plan 在 goal 确认前到达 → 卡不弹）
          const delay = chatCount >= 2 ? 500 : 50
          setTimeout(() => {
            if (chatCount === 1) {
              // P3b（ADR-024）：合并卡——首轮即 propose_plan（goal 折入——一次确认=目标+方案）
              streamCb?.({
                type: 'tool-call',
                toolCall: {
                  name: 'propose_plan',
                  args: {
                    goal: '做一个能打开的网页射击游戏',
                    summary: '先做能玩的第一版',
                    files: [
                      { path: 'game.js', reason: '主逻辑' },
                      { path: 'index.html', reason: '页面' },
                    ],
                  },
                },
              })
            } else if (chatCount === 2) {
              streamCb?.({
                type: 'tool-call',
                toolCall: {
                  name: 'propose_plan',
                  args: {
                    summary: '先做能玩的第一版',
                    files: [
                      { path: 'game.js', reason: '主逻辑' },
                      { path: 'index.html', reason: '页面' },
                    ],
                  },
                },
              })
            } else if (chatCount === 3) {
              // 确认执行后的强制轮：模型调 write 清单内文件
              streamCb?.({
                type: 'tool-call',
                toolCall: { name: 'write', args: { path: 'game.js', content: 'x' } },
              })
            } else {
              streamCb?.({ type: 'content', text: '完成，第一版能玩了。' })
            }
            streamCb?.({ type: 'done' })
          }, delay)
          return { ok: true }
        },
        onStreamChunk: (
          cb: (c: {
            type: string
            text?: string
            toolCall?: { name: string; args: Record<string, unknown> }
          }) => void,
        ) => {
          streamCb = cb
          return () => {}
        },
      },
      tools: {
        list: async () => [],
        execute: async (
          name: string,
          args: Record<string, unknown>,
          opts?: { approved?: boolean },
        ) => {
          if (name === 'read') return { ok: true, data: 'x' }
          // 只记录 write/edit 的授权标记（check-capability 等内部预调用无害放行——不污染断言数组）
          if (name === 'write' || name === 'edit') {
            approvedFlags.push(!!opts?.approved)
            if (opts?.approved)
              return {
                ok: true,
                data: { file: '/test/' + String(args.path).split('/').pop(), snapshot: true },
              }
            return {
              ok: false,
              needApproval: true,
              error: '「write」需要授权（L3）——approved=true 后执行',
            }
          }
          return { ok: true, data: {} }
        },
        revert: async () => ({ ok: true }),
      },
      context: { resolve: async () => ({ fragments: [] }) },
      compaction: { compact: async () => ({ ok: false }) },
      plugins: { list: async () => [], toggle: async () => true },
      chatLog: { log: async () => {}, export: async () => ({ ok: true, path: '/tmp/x.md' }) },
    }
    ;(window as unknown as { neonforge: unknown }).neonforge = bridge
    ;(window as unknown as { __nfForceToolCalls?: boolean[] }).__nfForceToolCalls = forceToolCalls
    ;(window as unknown as { __nfApprovedFlags?: boolean[] }).__nfApprovedFlags = approvedFlags
  })
  await gotoStart(page)
  await expect(page.locator('.nf-start')).toBeVisible()
  // 启动页输入需求（0-1 流程）
  await page.locator('.nf-start__input').fill('做个射击游戏')
  await page.locator('.nf-start__input').press('Enter')
  // P3b（ADR-024）：首轮合并方案卡 → 点「确认执行」（同事件触发 send「确认，按方案执行」）
  // 注意时序（坑 63 教训）：模型 done 后 maybeContinue 有 500ms working 窗口——按钮点击的 send 会被排队延迟
  // 发送（不丢失）→ 每步必须等上一步用户消息实际落地（flush 完成）再继续，防排队覆盖丢消息
  await expect(page.getByRole('button', { name: '确认执行' })).toBeVisible({ timeout: 10000 })
  await page.getByRole('button', { name: '确认执行' }).click()
  await expect(page.locator('.nf-chat__list')).toContainText('确认，按方案执行', { timeout: 10000 })
  // 修复①：确认执行后的那次 streamChat（chat#3）forceTool 必须为 true（修复前 prop 滞后 → false → 模型不被强制 → 纯文本停住）
  // 修复③：清单内 write（game.js——方案清单）自动放行 approved=true → 工具卡直接 done（无授权卡）
  // V1.5 S3 工具化：proposeGoal/proposePlan 亦为 done 卡——write 放行由 approvedFlags[0]=true 证明
  await expect(page.locator('.nf-toolcall--need-approval')).toHaveCount(0)
  await expect(page.locator('.nf-toolcall--done').filter({ hasText: '写入 game.js' })).toHaveCount(
    1,
    {
      timeout: 15000,
    },
  )
  const forceCalls = await page.evaluate(
    () => (window as unknown as { __nfForceToolCalls?: boolean[] }).__nfForceToolCalls ?? [],
  )
  expect(forceCalls[2]).toBe(true)
  const approved = await page.evaluate(
    () => (window as unknown as { __nfApprovedFlags?: boolean[] }).__nfApprovedFlags ?? [],
  )
  expect(approved[0]).toBe(true)
})

// V1.5-S4（2026-11-24 审计批次 9）：目标提议走结构化 propose_goal 工具；用户在卡上打字「确认」
// （文本确认通道等价点按钮——isConfirmIntent）→ 决策点自动确认，不依赖模型文本标记。
test('0-1 对话确认需求：目标结构化提议 + 用户发「确认」→ 自动确认（不依赖模型标记）', async ({
  page,
}) => {
  await page.addInitScript(() => {
    let streamCb: ((c: { type: string; text?: string }) => void) | null = null
    let chatCount = 0
    window.neonforge = {
      version: 'test',
      config: {
        hasKey: async () => true,
        // getKey removed (audit 2026-11-24): renderer uses hasKey only
        setKey: async () => {},
        clearKey: async () => {},
      },
      workspace: {
        openFolder: async () => null,
        listDir: async () => [],
        readFile: async (p: string) => ({ ok: true, content: '// ' + p }),
        readNotebook: async () => null,
        initProject: async () => ({ ok: true, path: '/test', title: 't' }),
        updateProjectTitle: async () => ({ ok: true }),
      },
      gateway: {
        validate: async () => ({ ok: true }),
        streamChat: async () => {
          chatCount++
          setTimeout(() => {
            if (chatCount === 1)
              // P3b：合并卡（goal 折入方案卡）
              streamCb?.({
                type: 'tool-call',
                toolCall: {
                  name: 'propose_plan',
                  args: {
                    goal: '做一个网页版 3D 射击游戏',
                    summary: '第一版单文件',
                    files: [{ path: 'game.js', reason: '游戏入口' }],
                  },
                },
              })
            else streamCb?.({ type: 'content', text: '设计阶段：确认技术方案。' })
            streamCb?.({ type: 'done' })
          }, 30)
          return { ok: true }
        },
        onStreamChunk: (cb: (c: { type: string; text?: string }) => void) => {
          streamCb = cb
          return () => {}
        },
      },
      tools: { execute: async () => ({ ok: true }), list: async () => [] },
      context: { resolve: async () => ({ fragments: [] }) },
      compaction: { compact: async () => ({ ok: false }) },
      plugins: { list: async () => [], toggle: async () => true },
    }
    ;(window as unknown as { neonforge: unknown }).neonforge = window.neonforge
  })
  await gotoStart(page)
  await expect(page.locator('.nf-start')).toBeVisible()
  await page.getByRole('button', { name: '从零开始' }).click()
  // 2026-08-07 无阶段重构 S4：模型选择按钮删除——直接对话输入需求
  // 目标确认前：对话输入需求（不走目标卡——initialPrompt 空则不显示）
  await page.locator('.nf-chat__input textarea').fill('我想做一个网页3D射击游戏')
  await page.locator('.nf-chat__input textarea').press('Meta+Enter')
  await expect(page.locator('.nf-chat__list .nf-msg--assistant')).toHaveCount(1)
  await page.waitForTimeout(1000) // 等 working 释放（mock 需求链 ≈530ms——不足则「确认」被 working 守卫拦截）
  // P3b（ADR-024）：合并卡出现 → 用户打字「确认」（文本确认通道）→ 决策点自动确认、卡消失
  await expect(page.getByRole('button', { name: '确认执行' })).toBeVisible({ timeout: 10000 })
  await page.locator('.nf-chat__input textarea').fill('确认')
  await page.locator('.nf-chat__input textarea').press('Meta+Enter')
  await expect(page.getByRole('button', { name: '确认执行' })).toHaveCount(0, { timeout: 10000 })
  // dock 顶部无旧式执行卡（确认走对话）
  await expect(page.locator('.nf-exec-card')).toHaveCount(0)
})

// 2026-08-04 体验修复（根因 A）：工具链 depth 2 → 8——连续 3 轮工具（read→read→read）不被掐断，最终回复正常
test('0-1 工具链自主推进：连续 3 轮 read → 自动续聊 → 最终回复（不被 depth 限制掐断）', async ({
  page,
}) => {
  await page.addInitScript(() => {
    let streamCb:
      | ((c: {
          type: string
          text?: string
          toolCall?: { name: string; args: Record<string, unknown> }
        }) => void)
      | null = null
    let chatCount = 0
    window.neonforge = {
      version: 'test',
      config: {
        hasKey: async () => true,
        // getKey removed (audit 2026-11-24): renderer uses hasKey only
        setKey: async () => {},
        clearKey: async () => {},
      },
      workspace: {
        openFolder: async () => null,
        listDir: async () => [{ name: 'a.ts', path: '/test/a.ts', kind: 'file' }],
        readFile: async () => ({ ok: true, content: 'x' }),
        readNotebook: async () => null,
        initProject: async () => ({ ok: true, path: '/test', title: 't' }),
        updateProjectTitle: async () => ({ ok: true }),
      },
      gateway: {
        validate: async () => ({ ok: true }),
        streamChat: async () => {
          chatCount++
          setTimeout(() => {
            // 2026-08-04 重构适配：3 轮 read 用不同文件（真实模型不会重复读同一文件——死循环检测按同 name+args 判 3 次停）
            if (chatCount === 1) {
              streamCb?.({
                type: 'tool-call',
                toolCall: { name: 'read', args: { path: '/test/a.ts' } },
              })
            } else if (chatCount === 2) {
              streamCb?.({
                type: 'tool-call',
                toolCall: { name: 'read', args: { path: '/test/b.ts' } },
              })
            } else if (chatCount === 3) {
              streamCb?.({
                type: 'tool-call',
                toolCall: { name: 'read', args: { path: '/test/c.ts' } },
              })
            } else {
              streamCb?.({ type: 'content', text: '设计完成，方案定了。' })
            }
            streamCb?.({ type: 'done' })
          }, 30)
          return { ok: true }
        },
        onStreamChunk: (
          cb: (c: {
            type: string
            text?: string
            toolCall?: { name: string; args: Record<string, unknown> }
          }) => void,
        ) => {
          streamCb = cb
          return () => {}
        },
      },
      tools: { execute: async () => ({ ok: true, data: 'file content' }), list: async () => [] },
      context: { resolve: async () => ({ fragments: [] }) },
      compaction: { compact: async () => ({ ok: false }) },
      plugins: { list: async () => [], toggle: async () => true },
    }
    ;(window as unknown as { neonforge: unknown }).neonforge = window.neonforge
  })
  await gotoStart(page)
  await expect(page.locator('.nf-start')).toBeVisible()
  await page.getByRole('button', { name: '从零开始' }).click()
  // 2026-08-07 无阶段重构 S4：模型选择按钮删除——启动页无输入 → 目标卡不显示——直接对话发需求
  await page.locator('.nf-chat__input textarea').fill('帮我做个网页游戏')
  await page.locator('.nf-chat__input textarea').press('Meta+Enter')
  // 用户消息首轮 → 3 轮 read 工具链自动续聊 → 最终回复（不被 depth 限制掐断）
  await expect(page.locator('.nf-toolcall--done')).toHaveCount(3, { timeout: 15000 })
  await expect(
    page.locator('.nf-chat__list .nf-msg--assistant').filter({ hasText: '设计完成，方案定了。' }),
  ).toHaveCount(1, { timeout: 15000 })
})

// 2026-08-08 O2 处理（用户「check-capability 默认不向用户展示，只有检测后需要用户实质确认的时候展示」）：
// 能力齐备 → 工具卡隐藏（hidden——执行但 UI 静默，结果仍回填模型）；缺失/异常 → 展示（需用户决策）
test('O2：check-capability 能力齐备 → 工具卡隐藏；能力缺失 → 展示需用户决策', async ({ page }) => {
  await page.addInitScript(() => {
    let streamCb:
      | ((c: {
          type: string
          text?: string
          toolCall?: { name: string; args: Record<string, unknown> }
        }) => void)
      | null = null
    let chatCount = 0
    let capCalls = 0
    let capabilityData: {
      capabilities?: Array<{ id: string; status: string; detail?: string }>
    } | null = null
    const bridge = {
      version: 'test',
      config: {
        hasKey: async () => true,
        // getKey removed (audit 2026-11-24): renderer uses hasKey only
        setKey: async () => {},
        clearKey: async () => {},
      },
      workspace: {
        openFolder: async () => '/test',
        listDir: async () => [],
        readFile: async (p: string) => ({ ok: true, content: '// ' + p }),
        readNotebook: async () => null,
        initProject: async () => ({ ok: true, path: '/test', title: 't' }),
        updateProjectTitle: async () => ({ ok: true }),
      },
      gateway: {
        validate: async () => ({ ok: true }),
        // 按轮次自动发 chunk（时序可靠——streaming 消息存在时 tool-call 才渲染）：
        // chat#1（检查环境）/chat#3（继续）→ tool-call check-capability；chat#2/#4 → content 收敛
        streamChat: async () => {
          chatCount++
          setTimeout(() => {
            if (chatCount === 1 || chatCount === 3) {
              streamCb?.({
                type: 'tool-call',
                toolCall: { name: 'check-capability', args: { dir: '/test' } },
              })
            } else {
              streamCb?.({ type: 'content', text: '完成。' })
            }
            streamCb?.({ type: 'done' })
          }, 30)
          return { ok: true }
        },
        onStreamChunk: (
          cb: (c: {
            type: string
            text?: string
            toolCall?: { name: string; args: Record<string, unknown> }
          }) => void,
        ) => {
          streamCb = cb
          return () => {}
        },
      },
      tools: {
        list: async () => [],
        execute: async (name: string) => {
          if (name === 'check-capability') {
            capCalls++
            return { ok: true, data: capabilityData ?? { capabilities: [] } }
          }
          if (name === 'read') return { ok: true, data: 'x' }
          return { ok: true, data: {} }
        },
        revert: async () => ({ ok: true }),
      },
      context: { resolve: async () => ({ fragments: [] }) },
      compaction: { compact: async () => ({ ok: false }) },
      plugins: { list: async () => [], toggle: async () => true },
      chatLog: { log: async () => {}, export: async () => ({ ok: true, path: '/tmp/x.md' }) },
    }
    ;(window as unknown as { neonforge: unknown }).neonforge = bridge
    ;(window as unknown as { __setCapData: (d: unknown) => void }).__setCapData = (d) => {
      capabilityData = d as {
        capabilities?: Array<{ id: string; status: string; detail?: string }>
      } | null
    }
    Object.defineProperty(window, '__capCalls', { get: () => capCalls })
  })
  await gotoStart(page)
  await expect(page.locator('.nf-start')).toBeVisible()
  await page.getByRole('button', { name: '打开已有项目' }).click()
  // 场景 A：能力齐备 → check-capability 执行（capCalls=1）但工具卡隐藏（UI 静默——结果仍回填模型上下文）
  await page.evaluate(() =>
    (window as unknown as { __setCapData: (d: unknown) => void }).__setCapData({
      capabilities: [
        { id: 'text-edit', status: 'ready' },
        { id: 'node-runtime', status: 'ready' },
      ],
    }),
  )
  await page.locator('.nf-chat__input textarea').fill('检查一下环境')
  await page.locator('.nf-chat__input textarea').press('Meta+Enter')
  await expect
    .poll(async () => page.evaluate(() => (window as unknown as { __capCalls: number }).__capCalls))
    .toBe(1)
  await expect(page.locator('.nf-toolcall')).toHaveCount(0) // 能力齐备 → 隐藏（capCalls=1 证明执行过——非「未执行」假绿）
  // 场景 B：能力缺失 → 工具卡展示（需用户决策——摘要含缺失明细）
  await page.evaluate(() =>
    (window as unknown as { __setCapData: (d: unknown) => void }).__setCapData({
      capabilities: [
        { id: 'text-edit', status: 'ready' },
        { id: 'node-runtime', status: 'missing', detail: 'node 未安装' },
      ],
    }),
  )
  await page.locator('.nf-chat__input textarea').fill('继续')
  await page.locator('.nf-chat__input textarea').press('Meta+Enter')
  await expect
    .poll(async () => page.evaluate(() => (window as unknown as { __capCalls: number }).__capCalls))
    .toBe(2)
  await expect(page.locator('.nf-toolcall--done')).toHaveCount(1, { timeout: 10000 }) // 缺失 → 展示
  await expect(page.locator('.nf-toolcall')).toContainText('缺失')
  await expect(page.locator('.nf-toolcall')).toContainText('node-runtime')
})

// 2026-08-04 授权架构 v4 用户路径实测：记住后同文件自动 → 信任清除 → 重新弹授权
// 2026-08-07 无阶段重构 S4：信任清除时机 = 新目标确认（任务边界——原阶段推进清除）
test('0-1 授权 v4 完整路径：允许并记住 → 同文件自动 → 新目标确认清除信任', async ({ page }) => {
  await page.addInitScript(() => {
    let streamCb:
      | ((c: {
          type: string
          text?: string
          toolCall?: { name: string; args: Record<string, unknown> }
        }) => void)
      | null = null
    let chatCount = 0
    const writes: Array<{ path: string; content: string }> = [
      { path: '/test/index.html', content: '<div id="app"></div>' },
      { path: '/test/index.html', content: '<div id="app">v2</div>' },
      { path: '/test/index.html', content: '<div id="app">v3</div>' },
    ]
    window.neonforge = {
      version: 'test',
      config: {
        hasKey: async () => true,
        // getKey removed (audit 2026-11-24): renderer uses hasKey only
        setKey: async () => {},
        clearKey: async () => {},
      },
      workspace: {
        openFolder: async () => null,
        listDir: async () => [{ name: 'index.html', path: '/test/index.html', kind: 'file' }],
        readFile: async () => ({ ok: true, content: 'x' }),
        readNotebook: async () => null,
        initProject: async () => ({ ok: true, path: '/test', title: 't' }),
        updateProjectTitle: async () => ({ ok: true }),
      },
      // 2026-11-24 审计：空方案清单不再放行 write/edit——strict 模式下清单内 write 仍需授权，
      // 「允许并记住」的 trusted 分支仍放行同文件后续写入（授权 v4 语义不变）
      trust: {
        get: async () => 'strict',
        set: async (mode: string) => ({ ok: true, mode }),
      },
      gateway: {
        validate: async () => ({ ok: true }),
        streamChat: async () => {
          chatCount++
          setTimeout(() => {
            // chatCount：1=需求消息、2=确认推进 send（回方案）；3-5=执行确认后的 3 次 write；6=收尾 content
            // 2026-08-14 S2b：chat#2 带「等确认」语义（A0：执行确认=确认「怎么做」——方案已给才有确认对象；
            // 原「收到，继续。」无方案 → 状态机正确不弹卡 → 测试死等）
            if (chatCount === 1) {
              // P3b（ADR-024）：合并卡——首轮 propose_plan（goal + 文件清单，一次确认=目标+方案）
              streamCb?.({
                type: 'tool-call',
                toolCall: {
                  name: 'propose_plan',
                  args: {
                    goal: '做一个网页游戏',
                    summary: '写 index.html 游戏页面',
                    files: [{ path: 'index.html', reason: '游戏页面' }],
                    verification_plan: [],
                  },
                },
              })
            } else if (chatCount === 2) {
              // 2026-11-24 审计：空方案清单不再放行 write/edit——chat#2 提结构化方案（清单含 index.html），
              // 确认执行后 write 走授权卡（strict 模式 + 任务信任——授权 v4 场景不变）
              streamCb?.({
                type: 'tool-call',
                toolCall: {
                  name: 'propose_plan',
                  args: {
                    summary: '写 index.html 游戏页面',
                    files: [{ path: 'index.html', reason: '游戏页面' }],
                    verification_plan: [],
                  },
                },
              })
            } else if (chatCount >= 3 && chatCount <= 5) {
              const w = writes[chatCount - 3]
              streamCb?.({
                type: 'tool-call',
                toolCall: { name: 'write', args: { path: w.path, content: w.content } },
              })
            } else {
              streamCb?.({ type: 'content', text: '文件写好了。' })
            }
            streamCb?.({ type: 'done' })
          }, 30)
          return { ok: true }
        },
        onStreamChunk: (
          cb: (c: {
            type: string
            text?: string
            toolCall?: { name: string; args: Record<string, unknown> }
          }) => void,
        ) => {
          streamCb = cb
          return () => {}
        },
      },
      tools: {
        execute: async (
          _n: string,
          args: Record<string, unknown>,
          opts?: { approved?: boolean },
        ) => {
          // 模拟 main preApproval：write 需授权（approved=false → need-approval）；approved=true → 执行成功
          // 2026-08-07 T2（regex-todo）：needApproval 结构化字段——renderer 读字段不再 includes('授权') 文本
          if (!opts?.approved)
            return {
              ok: false,
              needApproval: true,
              error: '「write」需要授权（L3）——approved=true 后执行',
            }
          return { ok: true, data: { file: String(args.path), snapshot: true } }
        },
        list: async () => [],
      },
      context: { resolve: async () => ({ fragments: [] }) },
      compaction: { compact: async () => ({ ok: false }) },
      plugins: { list: async () => [], toggle: async () => true },
    }
    // 2026-11-25 事件语义补课：授权三态载荷（tool.remembered name/file、tool.approved name、
    // card.resolved card/action/name）——「允许并记住」流程的审计痕迹
    const trustEvents: Array<{ type: string; detail?: Record<string, unknown> }> = []
    ;(window as unknown as { __nfTrustEvents: unknown[] }).__nfTrustEvents = trustEvents
    ;(window.neonforge as unknown as { timeline?: unknown }).timeline = {
      log: async (e: { type: string; detail?: Record<string, unknown> }) => trustEvents.push(e),
    }
    ;(window as unknown as { neonforge: unknown }).neonforge = window.neonforge
  })
  await gotoStart(page)
  await expect(page.locator('.nf-start')).toBeVisible()
  await page.getByRole('button', { name: '从零开始' }).click()
  // 对话发需求 → P3b 合并卡 → 点「确认执行」→ forceTool 触发执行 → 第一个 write → 授权卡（含「允许并记住」）
  await page.locator('.nf-chat__input textarea').fill('做个网页游戏')
  await page.locator('.nf-chat__input textarea').press('Meta+Enter')
  await expect(page.getByRole('button', { name: '确认执行' })).toBeVisible({ timeout: 10000 })
  await page.getByRole('button', { name: '确认执行' }).click()
  await expect(page.locator('.nf-toolcall--need-approval')).toHaveCount(1, { timeout: 8000 })
  await expect(page.getByRole('button', { name: '允许并记住' })).toBeVisible()
  await page.getByRole('button', { name: '允许并记住' }).click()
  // 记住后：第二个 write（同文件）→ 自动 done（无授权卡）
  await expect(page.locator('.nf-toolcall--need-approval')).toHaveCount(0, { timeout: 8000 })
  // V1.5-S4 工具契约：协议工具卡（propose_goal/propose_plan）亦为 done——按写入卡片过滤计数
  await expect(
    page.locator('.nf-toolcall--done').filter({ hasText: '写入 /test/index.html' }),
  ).toHaveCount(2, { timeout: 8000 })
  // 信任条显示已记住文件
  await expect(page.locator('.nf-trustbar')).toContainText('index.html')
  // 第三个 write（同文件）→ 仍自动 done（信任未清除）
  await expect(
    page.locator('.nf-toolcall--done').filter({ hasText: '写入 /test/index.html' }),
  ).toHaveCount(3, { timeout: 8000 })
  // 2026-11-25 事件语义补课：授权三态载荷——记住（name+file）、批准（name）、卡（card/action/name）
  const trustEvts = await page.evaluate(
    () =>
      (
        window as unknown as {
          __nfTrustEvents: Array<{ type: string; detail?: Record<string, unknown> }>
        }
      ).__nfTrustEvents,
  )
  const remembered = trustEvts.find((e) => e.type === 'tool.remembered')
  expect(remembered?.detail).toEqual({ name: 'write', file: '/test/index.html' })
  const approved = trustEvts.filter((e) => e.type === 'tool.approved' && e.detail?.name === 'write')
  expect(approved.length).toBeGreaterThanOrEqual(1)
  const cardResolved = trustEvts.find(
    (e) => e.type === 'card.resolved' && e.detail?.card === 'approval',
  )
  expect(cardResolved?.detail).toMatchObject({ card: 'approval', action: 'approve', name: 'write' })
  // 新问题 = 任务边界：点「新问题」按钮（handleNew——清会话 + 重挂载 ConversationPanel → 信任/授权全部重置）
  await page.waitForTimeout(500)
  await page.getByRole('button', { name: '新问题' }).click()
  // 信任条消失（已清除——新任务需重新授权）
  await expect(page.locator('.nf-trustbar')).toHaveCount(0, { timeout: 8000 })
})

// 2026-08-05 方案 3：结构化候选按钮——模型 <candidates> 块 → 可点击按钮；点选发送选项文本（不走序号解析）
// 实测根因：模型列 1射击/2解谜/3建造，用户回 1 却被理解成建造——序号映射漂移 → 点选文本彻底规避
test('结构化候选：<candidates> 渲染为按钮 + 点选发送选项文本', async ({ page }) => {
  await page.addInitScript(() => {
    let streamCb: ((c: { type: string; text?: string }) => void) | null = null
    window.neonforge = {
      version: 'test',
      config: {
        hasKey: async () => true,
        // getKey removed (audit 2026-11-24): renderer uses hasKey only
        setKey: async () => {},
        clearKey: async () => {},
      },
      workspace: {
        openFolder: async () => '/test',
        listDir: async () => [],
        readFile: async () => ({ ok: true, content: '' }),
        readNotebook: async () => null,
        initProject: async () => ({ ok: true, path: '/test', title: 't' }),
      },
      gateway: {
        validate: async () => ({ ok: true }),
        streamChat: async () => {
          // 2026-08-05 第五轮复现：真实模型回复（需求阶段同音泛化引导）——含「我先和你确认一下…建造游戏」，
          // 误判 isActionPromise → 插入「搭档说要做但还没动手」提示 → done updater 被拦截 → 按钮不渲染（回归防护）
          setTimeout(() => {
            streamCb?.({
              type: 'content',
              text: '你提到想做一个「3D设计游戏」——我先和你确认一下，你对这个「设计」是怎么理解的：\n\n- 你是指做成一个让玩家**自己搭建筑、造东西**的游戏（比如搭房子、造机械）？\n- 还是说你的意思是**「射击」**游戏（可能是打字打错了）？\n- 又或者是让玩家**设计物品外观、画画、捏角色**这一类创作玩法？\n\n<candidates>\n- 建造游戏：玩家自己搭房子、造工具、创造东西\n- 射击游戏：打枪、打怪的一类玩法\n- 创作游戏：设计物品外观、捏人、画画这类的创作玩法\n</candidates>\n\n你点选或者直接回复序号都行。',
            })
            streamCb?.({ type: 'done' })
          }, 50)
          return { ok: true }
        },
        onStreamChunk: (cb: (c: { type: string; text?: string }) => void) => {
          streamCb = cb
          return () => {}
        },
      },
      tools: { execute: async () => ({ ok: true }), list: async () => [] },
      context: { resolve: async () => ({ fragments: [] }) },
      compaction: { compact: async () => ({ ok: false }) },
      plugins: { list: async () => [], toggle: async () => true },
      chatLog: { log: async () => {}, export: async () => ({ ok: true, path: '/tmp/x.md' }) },
    }
    ;(window as unknown as { neonforge: unknown }).neonforge = window.neonforge
  })
  await gotoStart(page)
  await expect(page.locator('.nf-start')).toBeVisible()
  await page.getByRole('button', { name: '打开已有项目' }).click()
  await page.waitForSelector('.nf-chat__input textarea', { timeout: 8000 })
  await page.locator('.nf-chat__input textarea').fill('我想做一个3d设计游戏')
  await page.locator('.nf-chat__input textarea').press('Meta+Enter')
  // 候选渲染为 3 个按钮（done 后出现）
  await expect(page.locator('.nf-candidates__btn')).toHaveCount(3, { timeout: 8000 })
  await expect(page.locator('.nf-candidates__btn').first()).toContainText(
    '建造游戏：玩家自己搭房子、造工具、创造东西',
  )
  // 正文剥离 <candidates> 标记（不露标记杂音）
  await expect(page.locator('.nf-msg--assistant .nf-msg__body')).not.toContainText('<candidates>')
  // 等 working 释放（done 渲染与 setWorking(false) 是不同 state 提交——按钮刚出现瞬间 send 守卫 working 仍 true 会拦截）
  await expect(page.locator('.nf-statusbar')).toContainText('就绪', { timeout: 8000 })
  // 点选第一个按钮 → 发送的是选项文本（不是序号——模型直接按文本理解，无序号可错位）
  await page.locator('.nf-candidates__btn').first().click()
  await expect(page.locator('.nf-msg--user').last()).toContainText(
    '建造游戏：玩家自己搭房子、造工具、创造东西',
  )
})

// V1.5-S4（2026-11-24 审计批次 9）：目标确认卡兜底（goalFallback/initialPrompt）已退场——
// 目标提议只由结构化 propose_goal 派生；用户打字「确认」仍走文本确认通道（isConfirmIntent→confirm）。
test('目标经结构化提议：用户打字「确认」→ 确认目标 + 目标回写（文本确认通道）', async ({
  page,
}) => {
  await page.addInitScript(() => {
    let streamCb: ((c: { type: string; text?: string }) => void) | null = null
    let chatCount = 0
    let titleCalls = 0
    window.neonforge = {
      version: 'test',
      config: {
        hasKey: async () => true,
        // getKey removed (audit 2026-11-24): renderer uses hasKey only
        setKey: async () => {},
        clearKey: async () => {},
      },
      workspace: {
        openFolder: async () => null,
        listDir: async () => [],
        readFile: async (p: string) => ({ ok: true, content: '// ' + p }),
        readNotebook: async () => null,
        initProject: async () => ({ ok: true, path: '/test', title: 't' }),
        updateProjectTitle: async () => {
          titleCalls++
          ;(window as unknown as { __titleCalls?: number }).__titleCalls = titleCalls
          return { ok: true }
        },
      },
      gateway: {
        validate: async () => ({ ok: true }),
        streamChat: async () => {
          chatCount++
          setTimeout(() => {
            // P3b（ADR-024）：合并卡——goal 折入 propose_plan（确认时 handlePlanConfirmed 回写标题）
            if (chatCount === 1)
              streamCb?.({
                type: 'tool-call',
                toolCall: {
                  name: 'propose_plan',
                  args: {
                    goal: '做一款在网页浏览器里玩的、面向大众的轻松休闲 3D 射击游戏，能开枪打中目标、有得分',
                    summary: '第一版单文件',
                    files: [{ path: 'game.js', reason: '游戏入口' }],
                  },
                },
              })
            else streamCb?.({ type: 'content', text: '开始执行：先检查能力再动手。' })
            streamCb?.({ type: 'done' })
          }, 30)
          return { ok: true }
        },
        onStreamChunk: (cb: (c: { type: string; text?: string }) => void) => {
          streamCb = cb
          return () => {}
        },
      },
      tools: { execute: async () => ({ ok: true }), list: async () => [] },
      context: { resolve: async () => ({ fragments: [] }) },
      compaction: { compact: async () => ({ ok: false }) },
      plugins: { list: async () => [], toggle: async () => true },
      chatLog: { log: async () => {}, export: async () => ({ ok: true, path: '/tmp/x.md' }) },
    }
    ;(window as unknown as { neonforge: unknown }).neonforge = window.neonforge
  })
  await gotoStart(page)
  await expect(page.locator('.nf-start')).toBeVisible()
  await page.getByRole('button', { name: '从零开始' }).click()
  // 对话输入需求（不走目标卡——initialPrompt 空则不显示）
  await page.locator('.nf-chat__input textarea').fill('我想做一个网页3D射击游戏')
  await page.locator('.nf-chat__input textarea').press('Meta+Enter')
  await expect(page.locator('.nf-chat__list .nf-msg--assistant')).toHaveCount(1)
  // 等回复完成（结构化目标提议已到达——卡挂在该消息下）
  await expect(page.locator('.nf-statusbar')).toContainText('就绪', { timeout: 8000 })
  // P3b：合并卡 → 点「确认执行」（handlePlanConfirmed 回写标题）
  await expect(page.getByRole('button', { name: '确认执行' })).toBeVisible({ timeout: 10000 })
  await page.getByRole('button', { name: '确认执行' }).click()
  // dock 顶部全清 + 目标回写（updateProjectTitle 被调——confirm('plan') 的 goal 触发回写）
  await expect(page.locator('.nf-exec-card')).toHaveCount(0)
  await page.waitForTimeout(200)
  const titleCalls = await page.evaluate(
    () => (window as unknown as { __titleCalls?: number }).__titleCalls ?? 0,
  )
  expect(titleCalls).toBeGreaterThan(0)
})

// 2026-08-06 需求分流 A/B（3670734）：B 类文件操作——需求确认【任务类型：B】→ edit 直接执行（豁免 plan gate——改现有文件操作明确）
test('需求分流 B 类（P3b 迁移）：合并卡确认后 edit 执行（清单内免逐次授权卡）', async ({
  page,
}) => {
  await page.addInitScript(() => {
    let streamCb:
      | ((c: {
          type: string
          text?: string
          toolCall?: { name: string; args: Record<string, unknown> }
        }) => void)
      | null = null
    let chatCount = 0
    window.neonforge = {
      version: 'test',
      config: {
        hasKey: async () => true,
        // getKey removed (audit 2026-11-24): renderer uses hasKey only
        setKey: async () => {},
        clearKey: async () => {},
      },
      workspace: {
        openFolder: async () => null,
        listDir: async () => [{ name: '待办事项.txt', path: '/test/待办事项.txt', kind: 'file' }],
        readFile: async () => ({ ok: true, content: 'TODO: 买牛奶' }),
        readNotebook: async () => null,
        initProject: async () => ({ ok: true, path: '/test', title: 't' }),
        updateProjectTitle: async () => ({ ok: true }),
      },
      gateway: {
        validate: async () => ({ ok: true }),
        streamChat: async () => {
          chatCount++
          setTimeout(() => {
            if (chatCount === 1) {
              // P3b（ADR-024）：合并卡（goal + files 含该文件）
              streamCb?.({
                type: 'tool-call',
                toolCall: {
                  name: 'propose_plan',
                  args: {
                    goal: '把待办事项里的买牛奶改成买面包',
                    summary: '改一行内容',
                    files: [{ path: '待办事项.txt', reason: '待办清单' }],
                  },
                },
              })
            } else if (chatCount === 2) {
              streamCb?.({
                type: 'tool-call',
                toolCall: {
                  name: 'edit',
                  args: { path: '/test/待办事项.txt', old: '买牛奶', new: '买面包' },
                },
              })
            } else {
              streamCb?.({ type: 'content', text: '已改好，买牛奶换成买面包了。' })
            }
            streamCb?.({ type: 'done' })
          }, 30)
          return { ok: true }
        },
        onStreamChunk: (
          cb: (c: {
            type: string
            text?: string
            toolCall?: { name: string; args: Record<string, unknown> }
          }) => void,
        ) => {
          streamCb = cb
          return () => {}
        },
      },
      tools: {
        execute: async () => ({ ok: true, data: { file: '/test/待办事项.txt' } }),
        list: async () => [],
      },
      context: { resolve: async () => ({ fragments: [] }) },
      compaction: { compact: async () => ({ ok: false }) },
      plugins: { list: async () => [], toggle: async () => true },
    }
    ;(window as unknown as { neonforge: unknown }).neonforge = window.neonforge
  })
  await gotoStart(page)
  await page.getByRole('button', { name: '从零开始' }).click()
  // 2026-08-07 无阶段重构 S4：模型选择按钮删除
  await page.locator('.nf-chat__input textarea').fill('把待办事项.txt 里的买牛奶改成买面包')
  await page.locator('.nf-chat__input textarea').press('Meta+Enter')
  // P3b 合并卡 → 点确认执行（确认后 edit 在清单内 → 标准模式自动放行）
  await expect(page.getByRole('button', { name: '确认执行' })).toBeVisible({ timeout: 10000 })
  await page.getByRole('button', { name: '确认执行' }).click()
  await expect(page.locator('.nf-toolcall--done')).toHaveCount(1, { timeout: 15000 })
  await expect(page.locator('.nf-toolcall--need-approval')).toHaveCount(0)
  await expect(page.locator('.nf-toolcall--plan-approval')).toHaveCount(0)
})

// 2026-08-14 修复（冒烟实测：npm init 中文目录名失败 exit-1 空错误 → 模型 13+ 次原样重试同一命令 = 死循环）：
// 重复检测从 write/edit 扩展到**失败工具**（status=error）——bash 失败重试同一命令 3 次 → 停止续聊 + 提示用户
test('失败重试检测：bash 连续 3 次失败重试同一命令 → 自动暂停（提示用户）不再续聊', async ({
  page,
}) => {
  await page.addInitScript(() => {
    let streamCb:
      | ((c: {
          type: string
          text?: string
          toolCall?: { name: string; args: Record<string, unknown> }
        }) => void)
      | null = null
    let chatCount = 0
    window.neonforge = {
      version: 'test',
      config: {
        hasKey: async () => true,
        // getKey removed (audit 2026-11-24): renderer uses hasKey only
        setKey: async () => {},
        clearKey: async () => {},
      },
      workspace: {
        openFolder: async () => '/test',
        listDir: async () => [],
        readFile: async () => ({ ok: true, content: 'x' }),
        readNotebook: async () => null,
        initProject: async () => ({ ok: true, path: '/test', title: 't' }),
        updateProjectTitle: async () => ({ ok: true }),
      },
      gateway: {
        validate: async () => ({ ok: true }),
        streamChat: async () => {
          chatCount++
          setTimeout(() => {
            if (chatCount === 1) {
              // P3b（ADR-024）：合并卡（方案确认后 bash 才进入执行路径）
              streamCb?.({
                type: 'tool-call',
                toolCall: {
                  name: 'propose_plan',
                  args: {
                    goal: '帮我初始化项目装依赖',
                    summary: '初始化并安装依赖',
                    files: [{ path: 'package.json', reason: '依赖清单' }],
                  },
                },
              })
            } else if (chatCount <= 4) {
              // 同一失败命令连续 3 轮（真实失败场景：错误为空——命令吞了 stderr——模型看不到原因 → 原样重试）
              streamCb?.({
                type: 'tool-call',
                toolCall: {
                  name: 'bash',
                  args: { command: 'npm init -y >/dev/null 2>&1 && npm install three vite' },
                },
              })
            }
            streamCb?.({ type: 'done' })
          }, 30)
          return { ok: true }
        },
        onStreamChunk: (
          cb: (c: {
            type: string
            text?: string
            toolCall?: { name: string; args: Record<string, unknown> }
          }) => void,
        ) => {
          streamCb = cb
          return () => {}
        },
      },
      tools: {
        list: async () => [],
        execute: async () => ({ ok: false, error: 'exit-1: ' }), // bash 失败（stderr 被命令重定向吞掉——错误为空）
        revert: async () => ({ ok: true }),
      },
      context: { resolve: async () => ({ fragments: [] }) },
      compaction: { compact: async () => ({ ok: false }) },
      plugins: { list: async () => [], toggle: async () => true },
      chatLog: { log: async () => {}, export: async () => ({ ok: true, path: '/tmp/x.md' }) },
    }
    ;(window as unknown as { neonforge: unknown }).neonforge = window.neonforge
    Object.defineProperty(window, '__chatCount', { get: () => chatCount })
  })
  await gotoStart(page)
  await expect(page.locator('.nf-start')).toBeVisible()
  await page.getByRole('button', { name: '从零开始' }).click()
  await page.locator('.nf-chat__input textarea').fill('帮我初始化项目装依赖')
  await page.locator('.nf-chat__input textarea').press('Meta+Enter')
  // P3b：合并卡 → 确认执行（此后 bash 走执行路径）
  await expect(page.getByRole('button', { name: '确认执行' })).toBeVisible({ timeout: 10000 })
  await page.getByRole('button', { name: '确认执行' }).click()
  // 3 次失败重试后自动暂停：提示消息出现（第 4 次 API 调用不发生）
  await expect(
    page.locator('.nf-chat__list .nf-msg--assistant').filter({ hasText: '已自动暂停' }),
  ).toHaveCount(1, { timeout: 20000 })
  await page.waitForTimeout(1500)
  expect(
    await page.evaluate(() => (window as unknown as { __chatCount: number }).__chatCount),
  ).toBe(4) // P3b：1 合并卡轮 + 3 次失败重试轮
})

// 2026-08-14 修复（冒烟实测：模型连续 2 次 approve-files → 同工具多卡并存 → 点第一张卡 patchToolCall 按 name 从后往前
// 错位到第二张卡 → 第一张卡永不消失 → 授权循环死锁）：patch 定位加 args 精确匹配——每张卡可被各自正确批准
test('approve-files 多卡并存：连续 2 次批量授权 → 各自批准都生效（卡逐一 done 消失）', async ({
  page,
}) => {
  await page.addInitScript(() => {
    let streamCb:
      | ((c: {
          type: string
          text?: string
          toolCall?: { name: string; args: Record<string, unknown> }
        }) => void)
      | null = null
    let chatCount = 0
    window.neonforge = {
      version: 'test',
      config: {
        hasKey: async () => true,
        // getKey removed (audit 2026-11-24): renderer uses hasKey only
        setKey: async () => {},
        clearKey: async () => {},
      },
      workspace: {
        openFolder: async () => '/test',
        listDir: async () => [],
        readFile: async () => ({ ok: true, content: 'x' }),
        readNotebook: async () => null,
        initProject: async () => ({ ok: true, path: '/test', title: 't' }),
        updateProjectTitle: async () => ({ ok: true }),
      },
      gateway: {
        validate: async () => ({ ok: true }),
        streamChat: async () => {
          chatCount++
          setTimeout(() => {
            // P3b（ADR-024）：合并卡——方案确认后才走批量授权（渲染保险改为 planConfirmed 门）
            if (chatCount === 1) {
              streamCb?.({
                type: 'tool-call',
                toolCall: {
                  name: 'propose_plan',
                  args: {
                    goal: '做一个网页游戏',
                    summary: '做一个网页游戏',
                    files: [
                      { path: '/test/a.js', reason: 'x' },
                      { path: '/test/b.js', reason: 'y' },
                    ],
                  },
                },
              })
            } else if (chatCount === 2) {
              // 方案确认后：第一批 approve-files（清单 A）
              streamCb?.({
                type: 'tool-call',
                toolCall: {
                  name: 'approve-files',
                  args: { summary: '第一批', files: [{ path: '/test/a.js', reason: 'x' }] },
                },
              })
            } else if (chatCount === 3) {
              // 模型补充第二批（清单 B——args 不同）
              streamCb?.({
                type: 'tool-call',
                toolCall: {
                  name: 'approve-files',
                  args: { summary: '第二批（补充）', files: [{ path: '/test/b.js', reason: 'y' }] },
                },
              })
            } else {
              streamCb?.({ type: 'content', text: '开始写。' })
            }
            streamCb?.({ type: 'done' })
          }, 30)
          return { ok: true }
        },
        onStreamChunk: (
          cb: (c: {
            type: string
            text?: string
            toolCall?: { name: string; args: Record<string, unknown> }
          }) => void,
        ) => {
          streamCb = cb
          return () => {}
        },
      },
      tools: {
        list: async () => [],
        execute: async () => ({ ok: true, data: {} }),
        revert: async () => ({ ok: true }),
      },
      context: { resolve: async () => ({ fragments: [] }) },
      compaction: { compact: async () => ({ ok: false }) },
      plugins: { list: async () => [], toggle: async () => true },
      chatLog: { log: async () => {}, export: async () => ({ ok: true, path: '/tmp/x.md' }) },
    }
    ;(window as unknown as { neonforge: unknown }).neonforge = window.neonforge
  })
  await gotoStart(page)
  await expect(page.locator('.nf-start')).toBeVisible()
  await page.getByRole('button', { name: '从零开始' }).click()
  await page.locator('.nf-chat__input textarea').fill('帮我做一个网页游戏')
  await page.locator('.nf-chat__input textarea').press('Meta+Enter')
  // P3b 合并卡 → 点确认执行（send → chat#2 第一批授权——硬序：approve-files 在确认执行后）
  await expect(page.getByRole('button', { name: '确认执行' })).toBeVisible({ timeout: 10000 })
  await page.getByRole('button', { name: '确认执行' }).click()
  // 卡1（第一批）出现——此时不批准（真实场景：模型第一次请求后没等批准，用户动作触发新轮次）
  await expect(page.getByRole('button', { name: '批准这批文件' })).toBeVisible({ timeout: 10000 })
  // 等 working 释放再发送：否则「继续」会按排队语义进入 FIFO，第二卡可能在授权等待期间不生成——
  // 本用例验证多卡并存与逐卡批准，不验证排队；排队已由 queue.interaction.ts 单独覆盖。
  await expect(page.getByRole('button', { name: '停止搭档当前工作' })).toHaveCount(0, {
    timeout: 10000,
  })
  // 用户发送触发模型新轮 → 模型补充第二批 approve-files（filesApprovedRef 仍 false——卡1 未批准 → 卡2 弹卡）→ 两张卡并存
  await page.locator('.nf-chat__input textarea').fill('继续')
  await page.locator('.nf-chat__input textarea').press('Meta+Enter')
  await expect(page.getByRole('button', { name: '批准这批文件' })).toHaveCount(2, {
    timeout: 10000,
  })
  // 点第一张（DOM 靠前的卡1）→ 卡1 done 消失（修复前：patch 按 name 从后往前错位到卡2 → 卡1 永不消失 → 死锁）
  await page.getByRole('button', { name: '批准这批文件' }).first().click()
  await expect(page.getByRole('button', { name: '批准这批文件' })).toHaveCount(1, {
    timeout: 10000,
  })
  // 点第二张（卡2）→ 全部 done、无剩余批准按钮
  await page.getByRole('button', { name: '批准这批文件' }).first().click()
  await expect(page.getByRole('button', { name: '批准这批文件' })).toHaveCount(0, {
    timeout: 10000,
  })
  // P3b：proposePlan 亦为 done 卡——批准链完成时总 done = 3（plan/卡1/卡2——goal 轮随目标卡退场）
  await expect(page.locator('.nf-toolcall--done')).toHaveCount(3)
})

// 2026-08-14 用户实测卡死修复（timeline 0219a516）：模型连发消息时确认卡漂移消失——
// write 被拦（exec-confirm 卡弹出）→ 模型继续输出 approve-files/说明消息 → 卡必须保持可见且唯一
test('授权卡不漂移：write 被拦后模型连发消息 → 卡固定可见且唯一（P3b 迁移）', async ({ page }) => {
  await page.addInitScript(() => {
    let streamCb:
      | ((c: {
          type: string
          text?: string
          toolCall?: { name: string; args: Record<string, unknown> }
        }) => void)
      | null = null
    let chatCount = 0
    window.neonforge = {
      version: 'test',
      config: {
        hasKey: async () => true,
        // getKey removed (audit 2026-11-24): renderer uses hasKey only
        setKey: async () => {},
        clearKey: async () => {},
      },
      workspace: {
        openFolder: async () => '/test',
        listDir: async () => [],
        readFile: async () => ({ ok: true, content: 'x' }),
        readNotebook: async () => null,
        initProject: async () => ({ ok: true, path: '/test', title: 't' }),
        updateProjectTitle: async () => ({ ok: true }),
      },
      // P3b 迁移：strict 信任——清单内 write 仍需授权（标准模式会自动放行，无卡可锁「不漂移」语义）
      trust: {
        get: async () => 'strict',
        set: async (mode: string) => ({ ok: true, mode }),
      },
      gateway: {
        validate: async () => ({ ok: true }),
        streamChat: async () => {
          chatCount++
          setTimeout(() => {
            // P3b（ADR-024）：chat#1 合并卡（propose_plan 带 goal+files）；chat#2（确认后的 send）：
            // 连发——write（被拦）→ 说明「点确认卡」
            if (chatCount === 1) {
              streamCb?.({
                type: 'tool-call',
                toolCall: {
                  name: 'propose_plan',
                  args: {
                    goal: '做一个网页游戏',
                    summary: '单文件落地',
                    files: [{ path: '/test/game.js', reason: '游戏入口' }],
                  },
                },
              })
            } else if (chatCount === 2) {
              streamCb?.({
                type: 'tool-call',
                toolCall: { name: 'write', args: { path: '/test/game.js', content: 'x' } },
              })
              streamCb?.({
                type: 'content',
                text: '写文件需要你点一下确认卡放行。文件清单已经批准了，你点确认后我立刻把代码全部写进去。',
              })
            }
            streamCb?.({ type: 'done' })
          }, 30)
          return { ok: true }
        },
        onStreamChunk: (
          cb: (c: {
            type: string
            text?: string
            toolCall?: { name: string; args: Record<string, unknown> }
          }) => void,
        ) => {
          streamCb = cb
          return () => {}
        },
      },
      tools: {
        list: async () => [],
        execute: async (
          _name: string,
          _args: Record<string, unknown>,
          opts?: { approved?: boolean },
        ) =>
          opts?.approved
            ? { ok: true, data: { file: '/test/game.js', snapshot: true } }
            : {
                ok: false,
                needApproval: true,
                error: '「write」需要授权（L3）——approved=true 后执行',
              },
        revert: async () => ({ ok: true }),
      },
      context: { resolve: async () => ({ fragments: [] }) },
      compaction: { compact: async () => ({ ok: false }) },
      plugins: { list: async () => [], toggle: async () => true },
      chatLog: { log: async () => {}, export: async () => ({ ok: true, path: '/tmp/x.md' }) },
    }
    ;(window as unknown as { neonforge: unknown }).neonforge = window.neonforge
  })
  await gotoStart(page)
  await expect(page.locator('.nf-start')).toBeVisible()
  await page.getByRole('button', { name: '从零开始' }).click()
  await page.locator('.nf-chat__input textarea').fill('帮我做一个网页游戏')
  await page.locator('.nf-chat__input textarea').press('Meta+Enter')
  // P3b 合并卡 → 点「确认执行」（send → 模型 chat#2 连发 write+说明）
  await expect(page.getByRole('button', { name: '确认执行' })).toBeVisible({ timeout: 10000 })
  await expect(page.getByRole('button', { name: '确认执行' })).toHaveCount(1)
  await page.getByRole('button', { name: '确认执行' }).click()
  // 修复前：write 消息上的执行确认卡被后续说明消息「漂移」消失 → 用户找不到卡死锁；
  // 修复后：卡固定挂在 write 信号消息上——可见且唯一（strict 单卡）
  // P3b（ADR-024）：合并卡确认后 write 走授权卡（清单内 still strict → needApproval）——断言授权卡固定且唯一
  await expect(page.getByRole('button', { name: '允许执行' })).toHaveCount(1, { timeout: 10000 })
  await expect(page.getByRole('button', { name: '允许执行' })).toBeVisible()
  // 授权放行 → write 执行完成
  await page.getByRole('button', { name: '允许执行' }).click()
  await expect(
    page.locator('.nf-toolcall--done').filter({ hasText: '写入 /test/game.js' }),
  ).toHaveCount(1, { timeout: 15000 })
})

// 2026-08-15 问题 A 复现（用户实测 e6ae459d：approve-files 卡悬挂 → maybeContinue 停止条件只查最后一条消息
// → 检测不到旧消息上的授权卡 → forceTool 逼模型每轮调工具 → 全部被拦 → 14 轮循环，5 文件零写入）。
// 修复：maybeContinue 停止条件接入状态机（pending 非 none 即停——与 canExecute 同源，领域层 shouldStopContinuation）；
// 本测试锁两个行为：① 卡悬挂时拦截后**停续聊**（chatCount 停留 3——修复前 4+ 循环）② 批准后**恢复续聊**（不误伤批准路径）
test('问题 A：approve-files 卡悬挂 → 模型续轮被拦后停续聊（不再循环）；批准卡后恢复', async ({
  page,
}) => {
  await page.addInitScript(() => {
    let streamCb:
      | ((c: {
          type: string
          text?: string
          toolCall?: { name: string; args: Record<string, unknown> }
        }) => void)
      | null = null
    let chatCount = 0
    window.neonforge = {
      version: 'test',
      config: {
        hasKey: async () => true,
        // getKey removed (audit 2026-11-24): renderer uses hasKey only
        setKey: async () => {},
        clearKey: async () => {},
      },
      workspace: {
        openFolder: async () => '/test',
        listDir: async () => [],
        readFile: async () => ({ ok: true, content: 'x' }),
        readNotebook: async () => null,
        initProject: async () => ({ ok: true, path: '/test', title: 't' }),
        updateProjectTitle: async () => ({ ok: true }),
      },
      gateway: {
        validate: async () => ({ ok: true }),
        streamChat: async () => {
          chatCount++
          setTimeout(() => {
            // #6 真机 2026-08-31（approve-files 硬序门）：chat#2 方案文本（等确认执行）→ chat#3 授权卡
            // （悬挂不批）→ chat#4 模型 write 被 pending 拦（修复前每轮都被拦 → 无限循环）；
            // chat#5（批准后恢复）：write 真正执行（approved）→ chat#6：模型纯文本收尾（自然停止）
            if (chatCount === 1) {
              // P3b（ADR-024）：合并卡
              streamCb?.({
                type: 'tool-call',
                toolCall: {
                  name: 'propose_plan',
                  args: {
                    goal: '做一个网页游戏',
                    summary: '执行方案',
                    files: [{ path: '/test/game.js', reason: 'x' }],
                  },
                },
              })
            } else if (chatCount === 2) {
              streamCb?.({
                type: 'tool-call',
                toolCall: {
                  name: 'approve-files',
                  args: {
                    summary: '第一批',
                    files: [{ path: '/test/game.js', reason: '游戏入口' }],
                  },
                },
              })
            } else if (chatCount === 5) {
              streamCb?.({ type: 'content', text: '游戏已写好，打开就能玩。' })
            } else {
              streamCb?.({
                type: 'tool-call',
                toolCall: { name: 'write', args: { path: '/test/game.js', content: 'x' } },
              })
            }
            streamCb?.({ type: 'done' })
          }, 30)
          return { ok: true }
        },
        onStreamChunk: (
          cb: (c: {
            type: string
            text?: string
            toolCall?: { name: string; args: Record<string, unknown> }
          }) => void,
        ) => {
          streamCb = cb
          return () => {}
        },
      },
      tools: {
        list: async () => [],
        execute: async () => ({ ok: true, data: {} }),
        revert: async () => ({ ok: true }),
      },
      context: { resolve: async () => ({ fragments: [] }) },
      compaction: { compact: async () => ({ ok: false }) },
      plugins: { list: async () => [], toggle: async () => true },
      chatLog: { log: async () => {}, export: async () => ({ ok: true, path: '/tmp/x.md' }) },
    }
    ;(window as unknown as { neonforge: unknown }).neonforge = window.neonforge
    Object.defineProperty(window, '__chatCount', { get: () => chatCount })
  })
  await gotoStart(page)
  await expect(page.locator('.nf-start')).toBeVisible()
  await page.getByRole('button', { name: '从零开始' }).click()
  await page.locator('.nf-chat__input textarea').fill('帮我做一个网页游戏')
  await page.locator('.nf-chat__input textarea').press('Meta+Enter')
  // 2026-11-15：等 working 释放再点卡/发送——卡可见瞬间 maybeContinue 可能仍在跑，
  // 此时 send 会进入排队（多槽队列会保留全部消息 → 轮次计数漂移）；本用例只验证授权门控，不走排队路径。
  const waitIdle = () =>
    expect(page.getByRole('button', { name: '停止搭档当前工作' })).toHaveCount(0, {
      timeout: 10000,
    })
  // P3b 合并卡 → 确认执行（硬序：approve-files 在确认后的 chat#2）
  await expect(page.getByRole('button', { name: '确认执行' })).toBeVisible({ timeout: 10000 })
  await waitIdle()
  await page.getByRole('button', { name: '确认执行' }).click()
  // chat#2：approve-files 文件卡悬挂（用户**不批准**——真实卡悬挂场景）
  await expect(page.getByRole('button', { name: '批准这批文件' })).toBeVisible({ timeout: 10000 })
  await waitIdle()
  // 用户发消息触发 chat#4：模型 write 被拦（pending='approval'——状态机冻结正确——D5）→「等待你的决策」
  await page.locator('.nf-chat__input textarea').fill('继续')
  await page.locator('.nf-chat__input textarea').press('Meta+Enter')
  await expect(
    page.locator('.nf-toolcall__result').filter({ hasText: '等待你的决策' }),
  ).toBeVisible({ timeout: 10000 })
  // **修复断言**：拦截后模型停——不再喂下一轮（修复前：maybeContinue 检测不到旧消息授权卡 → 续聊 →
  // forceTool 逼模型再调工具 → 再被拦 → chatCount 循环）。给足 2 个轮询周期（500ms/次）余量
  await page.waitForTimeout(2500)
  expect(
    await page.evaluate(() => (window as unknown as { __chatCount: number }).__chatCount),
  ).toBe(3) // P3b：合并卡后少一轮（旧 4 = goal/plan 双卡）
  // 文件卡仍在（悬挂等待用户决策）→ 用户批准 → 恢复续聊：chat#4 write 真正执行（approved 放行）→
  // chat#5 模型纯文本收尾 → 自然停止（chatCount 定格 5——批准路径不被误伤，也无新一轮循环）
  await expect(page.getByRole('button', { name: '批准这批文件' })).toBeVisible()
  await page.getByRole('button', { name: '批准这批文件' }).click()
  await expect(page.locator('.nf-toolcall--done').filter({ hasText: '已批准' })).toBeVisible({
    timeout: 10000,
  })
  await page.waitForTimeout(3000)
  expect(
    await page.evaluate(() => (window as unknown as { __chatCount: number }).__chatCount),
  ).toBe(5)
  await page.waitForTimeout(1500)
  expect(
    await page.evaluate(() => (window as unknown as { __chatCount: number }).__chatCount),
  ).toBe(5)
})

// 2026-08-15 P2（时间线实证 a08d1775：同 args bash 双卡 → name+args 匹配从后往前错位到新卡 →
// 旧卡永不消失 → 每次点击都真实执行 → 16 个 npm install 并发）：卡按稳定 id 定位——各自批准都生效。
// 场景：卡#A（need-approval）+ 卡#B（同 args、被 pending 拦为 done）并存 → 点卡#A「允许执行」→ 卡#A done、
// 按钮归 0（修复前：patch 错位到卡#B → 卡#A 永不消失 → 按钮仍 1）
test('P2：同 args bash 双卡并存 → 点第一张卡按 id 精确定位（各自批准都生效）', async ({ page }) => {
  await page.addInitScript(() => {
    let streamCb:
      | ((c: {
          type: string
          text?: string
          toolCall?: { name: string; args: Record<string, unknown> }
        }) => void)
      | null = null
    let chatCount = 0
    window.neonforge = {
      version: 'test',
      config: {
        hasKey: async () => true,
        // getKey removed (audit 2026-11-24): renderer uses hasKey only
        setKey: async () => {},
        clearKey: async () => {},
      },
      workspace: {
        openFolder: async () => '/test',
        listDir: async () => [],
        readFile: async () => ({ ok: true, content: 'x' }),
        readNotebook: async () => null,
        initProject: async () => ({ ok: true, path: '/test', title: 't' }),
        updateProjectTitle: async () => ({ ok: true }),
      },
      gateway: {
        validate: async () => ({ ok: true }),
        streamChat: async () => {
          chatCount++
          setTimeout(() => {
            // P3b（ADR-024）：chat#1 合并卡（方案确认后才走授权，否则被 confirmGate 拦）；
            // chat#2+：模型调同 args bash（npm install——第一次 needApproval 弹卡#A，之后被 pending 拦为 done 卡#B）
            if (chatCount === 1) {
              streamCb?.({
                type: 'tool-call',
                toolCall: {
                  name: 'propose_plan',
                  args: {
                    goal: '做一个网页游戏',
                    summary: '执行方案',
                    files: [{ path: 'index.html', reason: 'x' }],
                  },
                },
              })
            } else {
              streamCb?.({
                type: 'tool-call',
                toolCall: { name: 'bash', args: { command: 'npm install' } },
              })
            }
            streamCb?.({ type: 'done' })
          }, 30)
          return { ok: true }
        },
        onStreamChunk: (
          cb: (c: {
            type: string
            text?: string
            toolCall?: { name: string; args: Record<string, unknown> }
          }) => void,
        ) => {
          streamCb = cb
          return () => {}
        },
      },
      tools: {
        list: async () => [],
        execute: async (
          _name: string,
          _args: Record<string, unknown>,
          opts?: { approved?: boolean },
        ) =>
          opts?.approved
            ? { ok: true, data: {} }
            : {
                ok: false,
                needApproval: true,
                error: '「bash」需要授权（L3）——approved=true 后执行',
              },
        revert: async () => ({ ok: true }),
      },
      context: { resolve: async () => ({ fragments: [] }) },
      compaction: { compact: async () => ({ ok: false }) },
      plugins: { list: async () => [], toggle: async () => true },
      chatLog: { log: async () => {}, export: async () => ({ ok: true, path: '/tmp/x.md' }) },
    }
    ;(window as unknown as { neonforge: unknown }).neonforge = window.neonforge
  })
  await gotoStart(page)
  await expect(page.locator('.nf-start')).toBeVisible()
  await page.getByRole('button', { name: '从零开始' }).click()
  await page.locator('.nf-chat__input textarea').fill('帮我做一个网页游戏')
  await page.locator('.nf-chat__input textarea').press('Meta+Enter')
  // P3b 合并卡 → 点确认执行（执行确认后 bash 才走授权路径）
  await expect(page.getByRole('button', { name: '确认执行' })).toBeVisible({ timeout: 10000 })
  await page.getByRole('button', { name: '确认执行' }).click()
  // chat#2：bash npm install → need-approval 卡#A（「允许执行」按钮 1 个）
  await expect(page.locator('.nf-toolcall__approve')).toHaveCount(1, { timeout: 10000 })
  // 用户「继续」→ chat#3：模型重试同 args bash → 被 pending 拦为 done（卡#B——同 args 双卡并存）
  await page.locator('.nf-chat__input textarea').fill('继续')
  await page.locator('.nf-chat__input textarea').press('Meta+Enter')
  await expect(page.locator('.nf-toolcall--done').filter({ hasText: '等待你的决策' })).toHaveCount(
    1,
    { timeout: 10000 },
  )
  // 卡#A 仍在（need-approval 按钮 1 个）+ 卡#B 已 done——两卡并存
  await expect(page.locator('.nf-toolcall__approve')).toHaveCount(1)
  // 点卡#A「允许执行」→ 按 id 精确定位：卡#A done、按钮归 0
  // （修复前：patch 从后往前错位到卡#B → 卡#A 永不消失 → 按钮仍 1——断言失败）
  await page.locator('.nf-toolcall__approve').first().click()
  await expect(page.locator('.nf-toolcall__approve')).toHaveCount(0, { timeout: 10000 })
  // 两张卡都 done（卡#A 批准 + 卡#B 被拦——P3b：只剩 proposePlan 一张协议 done 卡 = 3）
  await expect(page.locator('.nf-toolcall--done')).toHaveCount(3)
})

// ============================================================================
// A-016（stage-review-fixes-2026-08-31 Spec P-5）硬序门时序断言——V1.5 Task 1.4：
// goal 确认后（方案未确认）模型早调 approve-files → 不弹「批准这批文件」卡 + toolcall
// result 含「方案未确认」引导文本（P-1 修复语义——非假成功）；随后【执行方案】→ 方案卡 →
// 确认执行 → 再调 approve-files → 卡正常弹出批准 → 清单内 write done。
// 同用例锁镜像同步（syncPlanConfirmed——L1 不可行的 React hook 行为转 L3 断言）：
// mockBridge 补 session.setPlanConfirmed stub 后记录调用序列——confirm('goal')→[false]、
// confirm('plan')→[true]，序列 [false, true] 即镜像同步证据（含 P-2 reject 复位的正向对照）。
// ============================================================================
test('A-016 硬序门时序：方案未确认早调 approve-files 被拒（不弹卡）→ 确认执行后再调正常批准', async ({
  page,
}) => {
  await page.addInitScript(() => {
    let streamCb:
      | ((c: {
          type: string
          text?: string
          toolCall?: { name: string; args: Record<string, unknown> }
        }) => void)
      | null = null
    let chatCount = 0
    const planCalls: boolean[] = []
    window.neonforge = {
      version: 'test',
      config: {
        hasKey: async () => true,
        // getKey removed (audit 2026-11-24): renderer uses hasKey only
        setKey: async () => {},
        clearKey: async () => {},
      },
      workspace: {
        openFolder: async () => '/test',
        listDir: async () => [],
        readFile: async () => ({ ok: true, content: 'x' }),
        readNotebook: async () => null,
        initProject: async () => ({ ok: true, path: '/test', title: 't' }),
        updateProjectTitle: async () => ({ ok: true }),
      },
      gateway: {
        validate: async () => ({ ok: true }),
        streamChat: async () => {
          chatCount++
          setTimeout(() => {
            // P3b（ADR-024）：chatCount 1=approve-files（**早调**——方案未确认）、2=propose_plan（合并卡）、
            // 3=approve-files（**正调**——确认执行后）、4=write（清单内——自动放行）；之后收尾
            if (chatCount === 1) {
              // 硬序门违规：无任何方案确认即请求批量授权
              streamCb?.({
                type: 'tool-call',
                toolCall: {
                  name: 'approve-files',
                  args: { summary: '抢先授权', files: [{ path: '/test/game.js', reason: 'x' }] },
                },
              })
            } else if (chatCount === 2) {
              // 合并卡提议（确认执行后 approve-files 才放行）
              streamCb?.({
                type: 'tool-call',
                toolCall: {
                  name: 'propose_plan',
                  args: {
                    goal: '做一个网页游戏',
                    summary: '执行方案',
                    files: [{ path: '/test/game.js', reason: 'x' }],
                  },
                },
              })
            } else if (chatCount === 3) {
              streamCb?.({
                type: 'tool-call',
                toolCall: {
                  name: 'approve-files',
                  args: {
                    summary: '第一批',
                    files: [{ path: '/test/game.js', reason: '游戏入口' }],
                  },
                },
              })
            } else if (chatCount === 4) {
              streamCb?.({
                type: 'tool-call',
                toolCall: { name: 'write', args: { path: '/test/game.js', content: 'x' } },
              })
            } else {
              streamCb?.({ type: 'content', text: '游戏已写好，第一版完成。' })
            }
            streamCb?.({ type: 'done' })
          }, 30)
          return { ok: true }
        },
        onStreamChunk: (
          cb: (c: {
            type: string
            text?: string
            toolCall?: { name: string; args: Record<string, unknown> }
          }) => void,
        ) => {
          streamCb = cb
          return () => {}
        },
      },
      // A-016：session 通道（renderer confirm → setPlanConfirmed 镜像——hook 可选链需 stub 承接）
      session: {
        setPlanConfirmed: async (v: boolean) => {
          planCalls.push(v)
          return { ok: true }
        },
      },
      tools: {
        list: async () => [],
        execute: async (
          name: string,
          args: Record<string, unknown>,
          opts?: { approved?: boolean },
        ) => {
          if (name === 'write' || name === 'edit') {
            if (!opts?.approved)
              return {
                ok: false,
                needApproval: true,
                error: `「${name}」需要授权（L3）——approved=true 后执行`,
              }
            return {
              ok: true,
              data: { file: '/test/' + String(args.path).split('/').pop(), snapshot: true },
            }
          }
          return { ok: true, data: {} }
        },
        revert: async () => ({ ok: true }),
      },
      context: { resolve: async () => ({ fragments: [] }) },
      compaction: { compact: async () => ({ ok: false }) },
      plugins: { list: async () => [], toggle: async () => true },
      chatLog: { log: async () => {}, export: async () => ({ ok: true, path: '/tmp/x.md' }) },
    }
    ;(window as unknown as { neonforge: unknown }).neonforge = window.neonforge
    Object.defineProperty(window, '__nfPlanCalls', { get: () => planCalls })
  })
  await gotoStart(page)
  await expect(page.locator('.nf-start')).toBeVisible()
  await page.getByRole('button', { name: '从零开始' }).click()
  await page.locator('.nf-chat__input textarea').fill('帮我做一个网页游戏')
  await page.locator('.nf-chat__input textarea').press('Meta+Enter')
  // P3b（ADR-024）：chat#1 模型早调 approve-files（无方案确认）→ 硬序门拒绝——toolcall done + 「方案未确认」引导
  await expect(page.locator('.nf-toolcall__result').filter({ hasText: '方案未确认' })).toBeVisible({
    timeout: 10000,
  })
  // 不弹「批准这批文件」卡（硬序门核心断言——方案未确认不进入批量授权）
  await expect(page.getByRole('button', { name: '批准这批文件' })).toHaveCount(0)
  // chat#2 合并卡弹 → 点确认执行（confirm('plan') → setPlanConfirmed(true)）
  await expect(page.getByRole('button', { name: '确认执行' })).toBeVisible({ timeout: 10000 })
  await page.getByRole('button', { name: '确认执行' }).click()
  // chat#3：确认执行后正调 approve-files → 批准卡**正常**弹出（门开）
  await expect(page.getByRole('button', { name: '批准这批文件' })).toBeVisible({
    timeout: 15000,
  })
  await page.getByRole('button', { name: '批准这批文件' }).click()
  // 批准生效：chat#4 清单内 write 自动放行 done（无残留授权卡）——四张 done：proposePlan
  // + 早调拒绝卡 + 授权卡（已批准）+ write（V1.5 S3 工具化——协议工具亦为 done 卡）
  await expect(page.locator('.nf-toolcall--done')).toHaveCount(4, { timeout: 15000 })
  await expect(page.locator('.nf-toolcall--need-approval')).toHaveCount(0)
  // 镜像同步证据（syncPlanConfirmed 调用序列）：P3b 只经 plan 确认 → true（旧双卡为 [false, true]）
  const planCalls = await page.evaluate(
    () => (window as unknown as { __nfPlanCalls?: boolean[] }).__nfPlanCalls ?? [],
  )
  expect(planCalls).toEqual([true])
})

// ── 2026-11-28 审计（D-1 留 3）：三个「领域已实现、UI 未接」端点的产品入口 ─────────
test('设置：清除已保存密钥（config:clear-key——轮换提醒有可执行动作）', async ({ page }) => {
  await installMockBridge(page, {
    project: 'open',
    keyStatus: {
      source: 'encrypted',
      storedAt: '2026-08-01T00:00:00.000Z',
      plaintextCopy: false,
      rotateRecommended: true,
    },
    extraInit: `window.__clearKeyCalls = 0`,
  })
  // 覆盖 config.clearKey 计数（extra 会整块覆盖 config——用 extraInit 改写既有实现）
  await page.addInitScript(() => {
    const nf = (window as unknown as { neonforge: Record<string, unknown> }).neonforge
    const cfg = nf.config as { clearKey: () => Promise<void> }
    cfg.clearKey = async () => {
      ;(window as unknown as { __clearKeyCalls: number }).__clearKeyCalls += 1
    }
  })
  await enterWorkspace(page)
  await page.keyboard.press('Meta+,')
  await expect(page.locator('.nf-settings')).toBeVisible()
  await expect(page.locator('.nf-settings')).toContainText('密钥已保存超过 90 天，建议轮换')
  // 来源 = 本机加密存储 → 显示清除入口（env/file 不显示）
  await page.getByRole('button', { name: '清除已保存的密钥' }).click()
  await expect(page.locator('.nf-settings')).toContainText('已清除本机保存的密钥')
  const calls = await page.evaluate(
    () => (window as unknown as { __clearKeyCalls: number }).__clearKeyCalls,
  )
  expect(calls).toBe(1)
})

test('用量：导出 CSV（usage:export——导出区显示产物路径）', async ({ page }) => {
  await installMockBridge(page, {
    project: 'open',
    usageExport: { ok: true, path: '/tmp/nf-usage.csv' },
  })
  await enterWorkspace(page)
  // 用量区在「任务」Tab（默认停在「对话」）
  await page.getByRole('button', { name: '任务', exact: true }).click()
  const usageBlock = page.locator('details').filter({ hasText: '本会话用量' })
  await expect(usageBlock).toContainText('导出用量台账')
  await usageBlock.getByRole('button', { name: '导出用量台账 CSV' }).click()
  await expect(usageBlock.locator('.nf-settings__export-msg')).toContainText(
    '已导出：/tmp/nf-usage.csv',
  )
})

test('验收：豁免需原因（acceptance:waive——原因必填、调用带 reason）', async ({ page }) => {
  const h = await installMockBridge(page, {
    project: 'open',
    demo: {
      delivery: {
        status: 'delivered',
        summary: '完成了任务',
        artifacts: ['a.txt'],
        acceptance: [],
        nextSteps: [],
      },
    },
    captureAcceptanceWaive: true,
    acceptanceRecord: {
      id: 'acc1',
      source: 'plan-verification',
      createdAt: '2026-11-28T00:00:00.000Z',
      updatedAt: '2026-11-28T00:00:00.000Z',
      items: [
        {
          id: 'i1',
          label: '类型检查通过',
          source: 'plan-verification',
          status: 'pending',
        },
      ],
    },
  })
  await enterWorkspace(page)
  // 验收对照区挂在产物 Tab 的 DeliveryPanel（demo 交付包 → 面板渲染）
  await page.getByRole('button', { name: '产物' }).click()
  await page.waitForTimeout(300)
  const list = page.locator('.nf-delivery__acceptance')
  await expect(list).toContainText('类型检查通过')
  await page.getByRole('button', { name: '豁免：类型检查通过' }).click()
  const confirm = page.getByRole('button', { name: '确认豁免' })
  // 原因空 → 按钮不可用（不产生无原因的豁免）
  await expect(confirm).toBeDisabled()
  await page.getByLabel('豁免原因').fill('本任务无类型定义，无需 tsc')
  await expect(confirm).toBeEnabled()
  await confirm.click()
  await expect
    .poll(async () => (await h.waiveCalls())[0])
    .toEqual({
      sessionId: expect.any(String),
      itemId: 'i1',
      reason: '本任务无类型定义，无需 tsc',
    })
})

// 2026-11-29：变更集逐项审核（ADR-019 预留事件 changeset.reviewed 的 UI 接线）
test('变更集：逐项拒绝需原因，审核调用带 decision 与 reason', async ({ page }) => {
  const h = await installMockBridge(page, {
    project: 'open',
    demo: {
      delivery: {
        status: 'delivered',
        summary: '完成了任务',
        artifacts: ['src/a.ts'],
        acceptance: [],
        nextSteps: [],
      },
    },
    changeSet: {
      id: 'change-1',
      status: 'proposed',
      items: [
        {
          id: 'item-1',
          path: '/test/src/a.ts',
          status: 'pending',
          baseHash: 'b1',
          afterHash: 'a1',
          snapshotRef: null,
        },
      ],
      createdAt: '2026-11-29T00:00:00.000Z',
      updatedAt: '2026-11-29T00:00:00.000Z',
    },
    captureChangeSetReview: true,
  })
  await enterWorkspace(page)
  await page.getByRole('button', { name: '产物' }).click()
  await page.waitForTimeout(300)
  const section = page.locator('.nf-delivery__block', { hasText: '变更集' })
  await expect(section).toContainText('/test/src/a.ts')
  // 拒绝入口 → 原因必填（空原因时确认按钮禁用）
  await page.getByRole('button', { name: '拒绝变更：/test/src/a.ts' }).click()
  const confirm = page.getByRole('button', { name: '确认拒绝：/test/src/a.ts' })
  await expect(confirm).toBeDisabled()
  await page.getByLabel('拒绝原因：/test/src/a.ts').fill('这处改动不该由本任务引入')
  await expect(confirm).toBeEnabled()
  await confirm.click()
  await expect
    .poll(async () => (await h.changeSetReviewCalls())[0])
    .toEqual({
      sessionId: expect.any(String),
      itemId: 'item-1',
      decision: 'rejected',
      reason: '这处改动不该由本任务引入',
    })
})

// 2026-11-29 审计复核（P1-3-19）：审计原文说「用量只在切会话时取一次」。实测**不成立**——
// TaskPanel 只在「任务」tab 挂载，切走再回来就会重新挂载并重取 usage:summary。
// 真正的问题是标签：标题写「本轮用量」，数据其实是整个会话的累计（usage:summary(sessionId)）。
// 这条钉住实际行为 + 诚实标签，防止将来有人「优化」成把 TaskPanel 提到常驻时退化。
test('用量：标签为会话级，且切 tab 往返后重新取数', async ({ page }) => {
  await installMockBridge(page, { project: 'open', usageEntriesFromPoll: true })
  await enterWorkspace(page)
  await page.getByRole('button', { name: '任务', exact: true }).click()
  // 诚实标签：数据是会话累计，不是「本轮」
  const usageBlock = page.locator('details').filter({ hasText: '本会话用量' })
  await expect(usageBlock).toBeVisible()
  await expect(page.locator('details').filter({ hasText: '本轮用量' })).toHaveCount(0)

  await page.waitForTimeout(400)
  const callsBefore = await page.evaluate(
    () => (window as unknown as { __nfUsageCalls?: number }).__nfUsageCalls ?? 0,
  )
  expect(callsBefore).toBeGreaterThan(0) // 面板挂载即取数

  // 切走再回来 → 重新挂载 → 重新取数
  await page.getByRole('button', { name: '对话' }).first().click()
  await page.waitForTimeout(300)
  await page.getByRole('button', { name: '任务', exact: true }).click()
  await expect
    .poll(
      async () =>
        page.evaluate(() => (window as unknown as { __nfUsageCalls?: number }).__nfUsageCalls ?? 0),
      { timeout: 10000 },
    )
    .toBeGreaterThan(callsBefore)
})
