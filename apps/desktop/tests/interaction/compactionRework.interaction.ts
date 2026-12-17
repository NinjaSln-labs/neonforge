// 2026-12-04 ADR-022 E/F：压缩重构的端到端形态。
//
// 旧实现压缩后 setMessages 把 kept 区间重写成无 toolCalls 的纯文本气泡并持久化：
//   ① 用户回看历史工具卡消失（违反 ADR-013）；② 反复压缩；③ 24 条提示是假的。
// 新实现：UI 存档不动，只写「压缩标记」（请求历史 = system(摘要) + 存档尾部）——
// 本文件锁三条用户可观察的承诺：
//   1. 压缩后请求历史打头是 system 摘要，且尾部的工具轮完整（不会孤立 tool_call_id）；
//   2. UI 存档里工具卡还在（压缩不拍平用户看到的历史）；
//   3. 标记 + 存档一起持久化（恢复后请求历史仍是「摘要 + 尾部」，不会退回全量历史）。
//
// 构造：种子存档是 token 重的工具轮（每条工具结果 4000 汉字 ≈ 4K token——15 轮 ≈ 60K+
// 超过 128K 窗口的 60% 触发线）；bridge.compaction 用 extraInit 覆盖成固定摘要 + kept 尾部。
import { test, expect } from '@playwright/test'
import { installMockBridge, chunk } from './mockBridge'
import { gotoStart, sendChat } from './scenarios'

const ROUNDS = 20 // 20 × 4000 汉字 ≈ 80K token > 128K×60% 触发线
const FILE_BODY = '文件正文'.repeat(1000) // 4000 汉字 ≈ 4000 token

type SeedMsg = {
  id: string
  role: 'user' | 'assistant'
  content: string
  status: 'done'
  toolCalls?: Array<Record<string, unknown>>
}

/** 种子存档：每轮 user → assistant(toolCalls) → 工具结果 4000 字（token 重）。
 *  addInitScript 在每次导航（含 reload）都会跑——已存在存档时不覆盖，
 *  否则第二个用例 reload 后会把压缩标记冲掉，测不到「标记随存档久存」。 */
async function seedTokenHeavy(page: import('@playwright/test').Page, key = 'nf-session:/test') {
  await page.addInitScript(
    ({ rounds, fileBody, key }) => {
      if (localStorage.getItem(key)) return // 已持久化（reload）——保留现场
      const messages: SeedMsg[] = []
      for (let i = 0; i < rounds; i++) {
        messages.push({ id: `u-${i}`, role: 'user', content: `第 ${i} 轮：继续做`, status: 'done' })
        messages.push({
          id: `a-${i}`,
          role: 'assistant',
          content: '',
          status: 'done',
          toolCalls: [
            {
              id: `tc-${i}`,
              name: 'read',
              args: { path: `/test/f${i}.ts` },
              status: 'done',
              rawResult: fileBody,
            },
          ],
        })
      }
      localStorage.setItem(key, JSON.stringify({ version: 2, messages }))
    },
    { rounds: ROUNDS, fileBody: FILE_BODY, key },
  )
}

/**
 * 压缩桩：返回固定摘要 + 保留最后 3 轮（6 条——与 main 的 planCompaction 同形：kept 打头 user）。
 * 同时记录入参形态（第一项应该是 system 摘要行——增量压缩时旧摘要并入）。
 */
const compactStubInit = `
  window.__nfCompactCalls = 0;
  // V2-4：每次页面加载（含 reload）一个唯一 nonce——若恢复路径错误地重压，
  // 新摘要会带不同 nonce，逐字比较即转红（不只靠 __nfCompactCalls 计数）。
  window.__nfCompactNonce = 'n' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
  window.__nfCompactFirstRole = null;
  bridge.compaction = {
    compact: async (history) => {
      window.__nfCompactCalls++;
      window.__nfCompactFirstRole = history && history[0] ? history[0].role : null;
      return {
        ok: true,
        summary: '五节摘要#' + window.__nfCompactCalls + '·' + window.__nfCompactNonce + '：目标是对账脚本；方案已确认；已完成 20 轮读取。',
        kept: history.slice(-6),
        scrubbedChars: 100,
        originalChars: 1000,
      };
    },
  };
`

test('ADR-022 E：压缩后请求历史 = system 摘要 + 完整尾部（UI 工具卡不消失）', async ({ page }) => {
  const h = await installMockBridge(page, {
    project: 'open',
    capture: { sentMsgs: true },
    defaultRound: [chunk.content('继续'), chunk.done()],
    extraInit: compactStubInit,
  })
  await seedTokenHeavy(page)
  await gotoStart(page)
  await page.getByRole('button', { name: '打开已有项目' }).click()
  await expect(page.locator('.nf-chat')).toBeVisible()

  // 压缩前的存档确实带着工具卡（种子被接受）
  await expect(page.locator('.nf-toolcall').first()).toBeVisible()
  const cardsBefore = await page.locator('.nf-toolcall').count()
  expect(cardsBefore).toBe(ROUNDS)

  await sendChat(page, '继续')
  // 正对照：没有触发压缩（例如预算算错）时 __nfCompactCalls 恒 0 → 下面的断言红
  await expect.poll(() => h.readCapture<number>('__nfCompactCalls'), { timeout: 10000 }).toBe(1)

  // 请求历史：sysHint（system）之后的第二条是压缩摘要 system 行（压缩视图），不是全量存档
  const sent =
    (await h.readCapture<Array<{ role: string; content: string | null }>>('__nfSentMsgs')) ?? []
  expect(sent.length).toBeGreaterThan(0)
  expect(sent[0]?.role).toBe('system') // 搭档系统提示词
  expect(sent[1]?.role).toBe('system')
  expect(sent[1]?.content ?? '').toContain('五节摘要')
  // 「不再每轮重压」：压缩后请求视图变小（摘要 + 尾部）——请求条数远少于存档（40 条 + 本轮消息）
  expect(sent.length).toBeLessThan(40)
  // 尾部按存档重建：摘要 system 行之后第一条真是 user（buildHistory 展开工具轮后 tool 消息只跟在 tool_calls 后）
  const firstNonSystem = sent.findIndex((m) => m.role !== 'system')
  expect(firstNonSystem).toBeGreaterThan(1)
  expect(sent[firstNonSystem]?.role).toBe('user')

  // UI 存档不被压缩改写：工具卡还在（ADR-013——用户看到的历史永远完整）
  expect(await page.locator('.nf-toolcall').count()).toBe(cardsBefore)

  // 「不再每轮重压」（标记的核心承诺）：第二轮请求视图仍是「摘要 + 尾部」（小）→ 不再触发压缩。
  // 负对照：撤掉标记重建（candidate 退回全量历史）→ 第二轮又超阈值 → compactCalls 变 2 → 本断言红
  await sendChat(page, '再来一次')
  await expect(page.locator('body')).toContainText('再来一次', { timeout: 10000 })
  await page.waitForTimeout(1500)
  expect(await h.readCapture<number>('__nfCompactCalls')).toBe(1)
})

test('ADR-022 E：压缩标记随存档持久化——重开项目后请求历史仍是「摘要 + 尾部」', async ({ page }) => {
  const h = await installMockBridge(page, {
    project: 'open',
    capture: { sentMsgs: true },
    defaultRound: [chunk.content('好'), chunk.done()],
    extraInit: compactStubInit,
  })
  await seedTokenHeavy(page)
  await gotoStart(page)
  await page.getByRole('button', { name: '打开已有项目' }).click()
  await expect(page.locator('.nf-chat')).toBeVisible()

  await sendChat(page, '继续')
  await expect.poll(() => h.readCapture<number>('__nfCompactCalls'), { timeout: 10000 }).toBe(1)
  await expect(page.locator('body')).toContainText('好', { timeout: 10000 })

  // 标记已写进存档（version 2 记录里的 compaction 字段）
  const stored = await page.evaluate((key) => {
    const raw = localStorage.getItem(key)
    return raw
      ? (JSON.parse(raw) as { compaction?: { summary?: string; atMsgId?: string | null } })
      : null
  }, 'nf-session:/test')
  expect(stored?.compaction?.summary ?? '').toContain('五节摘要')

  // 重开项目（同一 rootPath → 恢复同一存档）——下一轮请求历史打头仍是摘要 system 行
  await page.reload()
  await gotoStart(page)
  await page.getByRole('button', { name: '打开已有项目' }).click()
  await expect(page.locator('.nf-chat')).toBeVisible()
  await sendChat(page, '接着来')
  await expect
    .poll(
      async () => {
        const msgs =
          (await h.readCapture<Array<{ role: string; content: string | null }>>('__nfSentMsgs')) ??
          []
        // sent[0] 是搭档系统提示词；压缩摘要 system 行紧跟其后
        return msgs[1]?.role === 'system' && (msgs[1]?.content ?? '').includes('五节摘要')
      },
      { timeout: 10000 },
    )
    .toBe(true)
})

// V2-4（2026-12-17）：快照摘要基准一致性断言——session-snapshot-v2-research.md 的
// 「恢复用固化、禁止恢复路径重压」从「包含五节摘要」升级为**逐字比较 + 计数为零**：
//   - 压缩当轮请求里的摘要行 = 固化摘要原文（前缀 + summary）；
//   - reload 恢复本身不调压缩；下一轮请求的摘要行与压缩当轮逐字相同；
//   - 存档中的标记摘要未被重写；UI 存档完整。
// 桩摘要在每次页面加载带唯一 nonce（见 compactStubInit）——恢复路径若重压会生成新 nonce。
test('V2-4 摘要基准固化：恢复逐字复用固化摘要、恢复路径不重压', async ({ page }) => {
  const h = await installMockBridge(page, {
    project: 'open',
    capture: { sentMsgs: true },
    defaultRound: [chunk.content('收到'), chunk.done()],
    extraInit: compactStubInit,
  })
  await seedTokenHeavy(page)
  await gotoStart(page)
  await page.getByRole('button', { name: '打开已有项目' }).click()
  await expect(page.locator('.nf-chat')).toBeVisible()

  await sendChat(page, '继续')
  await expect.poll(() => h.readCapture<number>('__nfCompactCalls'), { timeout: 10000 }).toBe(1)
  await expect(page.locator('body')).toContainText('收到', { timeout: 10000 })
  const storedSummary = await page.evaluate((key) => {
    const raw = localStorage.getItem(key)
    if (!raw) return null
    return (JSON.parse(raw) as { compaction?: { summary?: string } }).compaction?.summary ?? null
  }, 'nf-session:/test')
  expect(storedSummary).toContain('五节摘要#1·')

  const SENT_PREFIX = '对话早期摘要（压缩）：\n'
  const sentBefore =
    (await h.readCapture<Array<{ role: string; content: string | null }>>('__nfSentMsgs')) ?? []
  expect(sentBefore[1]?.role).toBe('system')
  expect(sentBefore[1]?.content).toBe(SENT_PREFIX + storedSummary)
  expect(sentBefore.length).toBeLessThan(40)

  // 重开项目（同一 rootPath）→ 恢复；恢复与下一轮发送都不应重压。
  await page.reload()
  await gotoStart(page)
  await page.getByRole('button', { name: '打开已有项目' }).click()
  await expect(page.locator('.nf-chat')).toBeVisible()
  await page.waitForTimeout(800)
  expect(await h.readCapture<number>('__nfCompactCalls')).toBe(0)

  await sendChat(page, '接着来')
  await expect
    .poll(
      async () => {
        const msgs =
          (await h.readCapture<Array<{ role: string; content: string | null }>>('__nfSentMsgs')) ??
          []
        return msgs.length > 0
      },
      { timeout: 10000 },
    )
    .toBe(true)
  const sentAfter =
    (await h.readCapture<Array<{ role: string; content: string | null }>>('__nfSentMsgs')) ?? []
  // 负对照：恢复路径不载入存档标记（compactionMarkerRef 保持 null）→ 全量 20 轮超阈值 →
  // 再次压缩（__nfCompactCalls=1、摘要带新 nonce）→ 以下断言红。
  expect(await h.readCapture<number>('__nfCompactCalls')).toBe(0)
  expect(sentAfter.length).toBeLessThan(40)
  expect(sentAfter[1]?.role).toBe('system')
  expect(sentAfter[1]?.content).toBe(sentBefore[1]?.content)
  expect((sentAfter[1]?.content ?? '').includes(storedSummary ?? '\u0000')).toBe(true)

  // 存档里的标记摘要未被重写；UI 存档完整（工具卡 20 张都在）。
  const storedAfter = await page.evaluate((key) => {
    const raw = localStorage.getItem(key)
    if (!raw) return null
    return (JSON.parse(raw) as { compaction?: { summary?: string } }).compaction?.summary ?? null
  }, 'nf-session:/test')
  expect(storedAfter).toBe(storedSummary)
  await page.waitForTimeout(500)
  expect(await page.locator('.nf-toolcall').count()).toBe(ROUNDS)
})

// V2-4 降级路径：存档里的标记边界已不在（旧数据 / 存档被换过）→ 丢弃标记、全量发送、
// 不注入「假摘要」（不能拿一条对应别的历史的摘要继续用）。
test('V2-4 降级：标记边界失效 → 丢弃标记、全量发送、不注入假摘要', async ({ page }) => {
  const h = await installMockBridge(page, {
    project: 'open',
    capture: { sentMsgs: true },
    defaultRound: [chunk.content('好'), chunk.done()],
    extraInit: compactStubInit,
  })
  await page.addInitScript(() => {
    const key = 'nf-session:/test'
    if (localStorage.getItem(key)) return
    localStorage.setItem(
      key,
      JSON.stringify({
        version: 2,
        messages: [
          { id: 'u-1', role: 'user', content: '种子消息一' },
          { id: 'a-1', role: 'assistant', content: '种子回复一' },
        ],
        compaction: {
          summary: '旧固化摘要不应被注入',
          atMsgId: 'ghost-id',
          at: '2026-12-01T00:00:00.000Z',
        },
      }),
    )
  })
  await gotoStart(page)
  await page.getByRole('button', { name: '打开已有项目' }).click()
  await expect(page.locator('.nf-chat')).toBeVisible()
  await sendChat(page, '接着来')
  await expect
    .poll(async () => ((await h.readCapture<Array<unknown>>('__nfSentMsgs')) ?? []).length > 0, {
      timeout: 10000,
    })
    .toBe(true)
  const sent =
    (await h.readCapture<Array<{ role: string; content: string | null }>>('__nfSentMsgs')) ?? []
  expect(await h.readCapture<number>('__nfCompactCalls')).toBe(0)
  expect(sent.some((m) => (m.content ?? '').includes('旧固化摘要不应被注入'))).toBe(false)
  expect(sent.some((m) => m.role === 'user' && (m.content ?? '').includes('种子消息一'))).toBe(true)
  expect(sent.some((m) => m.role === 'assistant' && (m.content ?? '').includes('种子回复一'))).toBe(
    true,
  )
})
