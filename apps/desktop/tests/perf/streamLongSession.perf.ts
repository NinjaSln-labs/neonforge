import { test, expect, type Page } from '@playwright/test'
import { installMockBridge, chunk } from '../interaction/mockBridge'

// 非人类、mock 流式长会话的渲染器性能基准（2026-12-02 新增，服务「性能门接入 CI」的前置诊断）：
// 在第 N 轮之后发送一份 60 块的流，记录每个 chunk 的「提交到下一帧」成本。
// 目的：验证「每 chunk 全量重渲染 + 全量持久化」是否随消息数增长而劣化。

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

async function enter(page: Page): Promise<void> {
  await page.goto('/')
  await expect(page.locator('.nf-start')).toBeVisible()
  await page.getByRole('button', { name: '打开已有项目' }).click()
  await page.waitForSelector('.nf-chat__input textarea', { timeout: 8000 })
}

async function send(page: Page, text: string): Promise<void> {
  const input = page.locator('.nf-chat__input textarea')
  await input.fill(text)
  await input.press('Meta+Enter')
}

test('长会话中每块流式更新的帧成本（mock，非人类）', async ({ page }) => {
  test.setTimeout(2400000)
  await installMockBridge(page, { project: 'open', manualEmit: true })
  await enter(page)

  const rounds = Number(process.env.NF_STREAM_ROUNDS || '100')
  const chunksPerRound = Number(process.env.NF_STREAM_CHUNKS || '60')
  const results: Array<{
    round: number
    msgs: number
    lsKB: number
    frameAvgMs: number
    frameP95Ms: number
    longFrames: number
  }> = []

  for (let r = 1; r <= rounds; r++) {
    await send(page, `第 ${r} 轮`)
    await sleep(50)
    const chunks = Array.from({ length: chunksPerRound }, (_, i) =>
      chunk.content(`${i} ${'内容填充'.repeat(20)}`),
    )
    await page.evaluate(
      ({ cs }) => {
        const g = window as unknown as {
          __emit?: (c: unknown) => void
          __perfFrames?: number[]
          __perfStop?: () => void
        }
        if (!g.__emit) throw new Error('emit missing')
        // 2026-12-02 修探针自身的缺陷：原写法只判 `if (g.__perfFrames)` 就自我递归，
        // 这个条件永远为真——每轮遗留一个永不停止的 rAF 循环，40 轮后几十个循环同时跑。
        // 会污染采样（同一帧被重复 push 多次）。改为显式 stop：下一轮开始前先停掉上一轮。
        // 注意：不声称它是某次 160 s 慢运行的根因——那次实测证伪，是并发的遗留 vite 抢 CPU。
        g.__perfStop?.()
        g.__perfFrames = []
        let stopped = false
        g.__perfStop = () => {
          stopped = true
        }
        let last = performance.now()
        const tick = () => {
          if (stopped) return
          const now = performance.now()
          if (g.__perfFrames) g.__perfFrames.push(now - last)
          last = now
          requestAnimationFrame(tick)
        }
        requestAnimationFrame(tick)
        for (const c of cs) g.__emit(c)
        g.__emit({ type: 'done' })
      },
      { cs: chunks },
    )
    await sleep(120)
    const stats = await page.evaluate(() => {
      const f = (window as unknown as { __perfFrames?: number[] }).__perfFrames ?? []
      const raw = localStorage.getItem(
        Object.keys(localStorage).find((k) => k.includes('session')) ?? '',
      )
      const s = f.slice(2).sort((a, b) => a - b)
      const q = (p: number) =>
        s.length ? s[Math.min(s.length - 1, Math.floor(p * s.length))] : null
      return {
        n: s.length,
        avg: s.length ? s.reduce((a, b) => a + b, 0) / s.length : null,
        p95: q(0.95),
        long: s.filter((v) => v > 50).length,
        lsKB: raw ? Math.round(raw.length / 1024) : 0,
        msgs: document.querySelectorAll('.nf-msg').length,
      }
    })
    results.push({
      round: r,
      msgs: stats.msgs,
      lsKB: stats.lsKB,
      frameAvgMs: stats.avg ?? 0,
      frameP95Ms: stats.p95 ?? 0,
      longFrames: stats.long,
    })
  }

  // 前 1/3 vs 后 1/3 的帧成本对比（增长趋势即回归信号）
  const n = results.length
  const head = results.slice(0, Math.floor(n / 3))
  const tail = results.slice(-Math.floor(n / 3))
  const avg = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length
  const report = {
    rounds: n,
    headFrameAvgMs: +avg(head.map((r) => r.frameAvgMs)).toFixed(2),
    tailFrameAvgMs: +avg(tail.map((r) => r.frameAvgMs)).toFixed(2),
    headFrameP95: +avg(head.map((r) => r.frameP95Ms)).toFixed(2),
    tailFrameP95: +avg(tail.map((r) => r.frameP95Ms)).toFixed(2),
    headLong: avg(head.map((r) => r.longFrames)),
    tailLong: avg(tail.map((r) => r.longFrames)),
    tailLsKB: results[n - 1].lsKB,
    perRound: results,
  }
  process.stdout.write('NF_STREAM_LONG_RESULT ' + JSON.stringify(report) + '\n')
  // 断言：后段帧成本不得比前段劣化 > 1.5 倍（先建立事实；
  // 若当前实现已超线，测试会红并给出可复核的数字——这是诊断，不是门禁）
  expect(report.tailFrameAvgMs).toBeLessThan(report.headFrameAvgMs * 1.5 + 1)
  expect(report.tailFrameP95).toBeLessThan(report.headFrameP95 * 1.5 + 2)
})
