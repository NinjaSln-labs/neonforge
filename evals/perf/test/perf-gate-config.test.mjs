// perf-gate 判定核心单测（node:test，无外部依赖——与 evals/adapter/test 同约定）
//
// ADR-012：每条新机制要有一个能红的负对照。本文件的用例就是统计口径修正的负对照：
//   · p50 门控：中位数超限 → fail；单次尾部尖刺（p95 巨大、p50 正常）→ pass
//   · p95 降级 INFO：p95 超限不 fail
//   · CI 放宽只作用于 absolute 指标；比值型不放宽
// 跑法（仓库根）：node --test evals/perf/test/perf-gate-config.test.mjs
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const { CHECKS, evaluateMetric, checkPassed } = require('../perf-gate-config.cjs')

function findMetric(checkId, key) {
  const check = CHECKS.find((c) => c.id === checkId)
  assert.ok(check, `check ${checkId} missing`)
  const m = check.metrics.find((x) => (x.key || x.path) === key)
  assert.ok(m, `metric ${key} missing in ${checkId}`)
  return m
}

test('tools 门控指标是 p50，不是 p95（尾部尖刺不得打穿）', () => {
  const tools = CHECKS.find((c) => c.id === 'tools')
  const gated = tools.metrics.filter((m) => !m.info && (m.key || '').includes('.p50'))
  assert.equal(gated.length, 5, '五个工具都应有 p50 门控')
  for (const name of ['read', 'search', 'write', 'edit', 'bash']) {
    const p95 = findMetric('tools', `tools.${name}.p95`)
    assert.equal(p95.info, true, `${name}.p95 应为 INFO（不进判定）`)
  }
})

test('tools.bash：p50 正常、p95 尖刺 → 通过（复现 2026-12-05 CI 假红的形状）', () => {
  const m = findMetric('tools', 'tools.bash.p50')
  const summary = { tools: { bash: { p50: 4.1, p95: 257.9 } } }
  const r = evaluateMetric(m, summary, 'linux', {})
  assert.equal(r.status, 'pass')
})

test('tools.bash：p50 超限 → fail（真正的回归仍能红）', () => {
  const m = findMetric('tools', 'tools.bash.p50')
  const summary = { tools: { bash: { p50: 80, p95: 90 } } }
  const r = evaluateMetric(m, summary, 'linux', {})
  assert.equal(r.status, 'fail')
})

test('tools.bash.p95 是 INFO：超限也不 fail', () => {
  const m = findMetric('tools', 'tools.bash.p95')
  const summary = { tools: { bash: { p50: 4.1, p95: 257.9 } } }
  const r = evaluateMetric(m, summary, 'linux', {})
  assert.equal(r.status, 'info')
})

test('first-token renderer 用 p50 门控（3 样本时 p95=max 的假红形状）', () => {
  const m = findMetric('first-token', 'gate.firstToken.rendererP50')
  // run47509481744 attempt-1：p95 2324，rerun 同提交 107 —— 3 样本中位数正常
  const summary = { renderer: { n: 3, p50: 112, p95: 2324.2 } }
  const r = evaluateMetric(m, summary, 'linux', {})
  assert.equal(r.status, 'pass')
  assert.equal(
    evaluateMetric(findMetric('first-token', 'gate.firstToken.rendererP95'), summary, 'linux', {})
      .status,
    'info',
  )
})

test('renderer p50 超限 → fail（真正的渲染器回归仍能红）', () => {
  const m = findMetric('first-token', 'gate.firstToken.rendererP50')
  const summary = { renderer: { n: 3, p50: 2000, p95: 2100 } }
  assert.equal(evaluateMetric(m, summary, 'linux', {}).status, 'fail')
})

test('gateway 用 p50，p95 为 INFO', () => {
  const gated = findMetric('first-token', 'gate.firstToken.gatewayP50')
  const summary = { firstAnyDelta: { p50: 4, p95: 500 } }
  assert.equal(evaluateMetric(gated, summary, 'linux', {}).status, 'pass')
  assert.equal(
    evaluateMetric(findMetric('first-token', 'gate.firstToken.gatewayP95'), summary, 'linux', {})
      .status,
    'info',
  )
})

test('CI ×1.5 放宽只作用于 absolute 指标（stream-long 比值不放宽）', () => {
  const avg = findMetric('stream-long', 'stream.long.tailOverHeadFrameAvg')
  // 1.6 > 1.5 且无 absolute → CI 模式下仍按 1.5 判定
  const summary = { tailOverHeadFrameAvg: 1.6 }
  const r = evaluateMetric(avg, summary, 'linux', { NF_PERF_CI: '1' })
  assert.equal(r.status, 'fail')
  // 而 absolute 指标在 CI 下按 ×1.5 放宽
  const bash = findMetric('tools', 'tools.bash.p50')
  const s2 = { tools: { bash: { p50: 70 } } }
  assert.equal(evaluateMetric(bash, s2, 'linux', { NF_PERF_CI: '1' }).status, 'pass')
  assert.equal(evaluateMetric(bash, s2, 'linux', {}).status, 'fail')
})

test('缺失指标 → fail；darwin 的 allowNull PSS → skip；缺阈值 → fail（fail-closed）', () => {
  const pss = findMetric('startup', 'startup.cold.totalPssMBMedian')
  assert.equal(
    evaluateMetric(pss, { cold: { totalPssMBMedian: null } }, 'linux', {}).status,
    'fail',
  )
  assert.equal(
    evaluateMetric(pss, { cold: { totalPssMBMedian: null } }, 'darwin', {}).status,
    'skip',
  )

  const ready = findMetric('startup', 'startup.cold.readyScreenMsMedian')
  const d = evaluateMetric(ready, { cold: { readyScreenMsMedian: 1 } }, 'darwin', {})
  assert.equal(d.status, 'pass')
  // 2026-12-09 审查 finding 4：无阈值平台以前 skip（静默无覆盖）——现在 fail-closed
  const x = evaluateMetric(ready, { cold: { readyScreenMsMedian: 1 } }, 'win32', {})
  assert.equal(x.status, 'fail')
  assert.match(x.reason, /阈值缺失/)
})

test('非数值实际值 fail-closed（"4.1"/true/[]/负数不得静默 pass）', () => {
  const m = findMetric('stream-long', 'stream.long.tailOverHeadFrameAvg')
  for (const bad of ['4.1', true, [], -50, Number.NaN, Number.POSITIVE_INFINITY]) {
    const r = evaluateMetric(m, { tailOverHeadFrameAvg: bad }, 'linux', {})
    assert.equal(r.status, 'fail', `actual=${JSON.stringify(bad)} 应 fail`)
    assert.match(r.reason, /非有限数值/)
  }
  // 正常数值仍 pass（负对照）
  assert.equal(evaluateMetric(m, { tailOverHeadFrameAvg: 1.0 }, 'linux', {}).status, 'pass')
})

test('renderer 样本数门控：n<3 → fail（中位数退化防护）', () => {
  const n = findMetric('first-token', 'first-token.renderer.n')
  assert.equal(evaluateMetric(n, { renderer: { n: 3 } }, 'linux', {}).status, 'pass')
  assert.equal(evaluateMetric(n, { renderer: { n: 2 } }, 'linux', {}).status, 'fail')
  assert.equal(evaluateMetric(n, { renderer: {} }, 'linux', {}).status, 'fail')
})

test('启动尾部信号以 INFO 行存在（中位数门禁对极端慢启动全绿时必须可见）', () => {
  const startup = CHECKS.find((c) => c.id === 'startup')
  const infoRows = startup.metrics.filter((m) => m.info === true)
  assert.equal(infoRows.length, 2, 'readyScreenMsP95 / totalPssMBP95 两个 INFO 行')
  assert.ok(infoRows.some((m) => m.path === 'cold.readyScreenMsP95'))
  assert.ok(infoRows.some((m) => m.path === 'cold.totalPssMBP95'))
  // INFO 行不吃极限值（15000ms 也只报 info，不 fail——它就是记录用）
  const r = evaluateMetric(
    startup.metrics.find((m) => m.path === 'cold.readyScreenMsP95'),
    { cold: { readyScreenMsP95: 15000 } },
    'linux',
    {},
  )
  assert.equal(r.status, 'info')
})

test('checkPassed：info / skip 不算失败，fail 算；空数组 fail（防真空通过）', () => {
  assert.equal(checkPassed([{ status: 'pass' }, { status: 'info' }, { status: 'skip' }]), true)
  assert.equal(checkPassed([{ status: 'pass' }, { status: 'fail' }]), false)
  assert.equal(checkPassed([]), false)
})

test('stream-long 两个比值指标仍是门控（历史上从未假红）', () => {
  const avg = findMetric('stream-long', 'stream.long.tailOverHeadFrameAvg')
  assert.equal(avg.info, undefined)
  const p95 = findMetric('stream-long', 'stream.long.tailOverHeadFrameP95')
  assert.equal(p95.info, undefined)
})
