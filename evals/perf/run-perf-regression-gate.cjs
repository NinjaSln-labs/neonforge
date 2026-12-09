// 性能回归门（初版）：串行运行已有 mock 基线探针，按平台阈值判定。
//
// 只测量，不改产品代码；全部场景使用假 Key / 本地 mock / 真实网络关闭，
// 子进程环境在启动前剔除凭据类变量。阈值是回归上限，不是 SLO 或承诺值。
//
// 用法（仓库根）：
//   node evals/perf/run-perf-regression-gate.cjs
//   node evals/perf/run-perf-regression-gate.cjs --only startup,tools
//   node evals/perf/run-perf-regression-gate.cjs --dry-run
//   node evals/perf/run-perf-regression-gate.cjs --host darwin
//
// 退出码：0 = 全部通过；1 = 有指标超限或检查运行失败；2 = 参数/环境错误。

const { spawnSync } = require('node:child_process')
const { existsSync, mkdirSync, readFileSync, writeFileSync } = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const repoRoot = path.resolve(__dirname, '../..')
const scratchDir = path.join(repoRoot, '.scratch/evals/perf')

function parseArgs(argv) {
  const opts = {
    host: process.platform === 'darwin' ? 'darwin' : 'linux',
    only: null,
    dryRun: false,
    outDir: null,
  }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--host') opts.host = argv[++i]
    else if (a === '--only') opts.only = argv[++i]
    else if (a === '--dry-run') opts.dryRun = true
    else if (a === '--out-dir') opts.outDir = argv[++i]
    else throw new Error(`unknown arg ${a}`)
  }
  if (!['linux', 'darwin'].includes(opts.host)) throw new Error(`unknown host ${opts.host}`)
  return opts
}

function sanitizedEnv() {
  const keep = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (/(KEY|SECRET|TOKEN|PASSWORD|CREDENTIAL|MAGPIE|OPENAI|ANTHROPIC)/i.test(key)) continue
    keep[key] = value
  }
  return keep
}

// 2026-12-07：配置与判定抽到 perf-gate-config.cjs（纯函数，便于 node:test 单测）。
const { CHECKS, evaluateMetric, checkPassed } = require('./perf-gate-config.cjs')

function fmt(value) {
  if (value == null) return 'null'
  if (typeof value === 'number') return Number.isInteger(value) ? String(value) : value.toFixed(1)
  return String(value)
}

function readSummary(outPath) {
  if (!existsSync(outPath)) return null
  const lines = readFileSync(outPath, 'utf8').split('\n')
  let summary = null
  for (const line of lines) {
    if (!line.trim()) continue
    try {
      const row = JSON.parse(line)
      if (row.type === 'summary') summary = row
    } catch {
      /* 坏行忽略，探针自身会报错 */
    }
  }
  return summary
}

function runCheck(check, host, outDir) {
  const outPath = path.join(outDir, `${check.id}.jsonl`)
  const args = [path.join(__dirname, check.runner), ...check.args, '--out', outPath]
  const started = Date.now()
  // 2026-12-09 审查 finding 9：原统一 300000（5 min）让 per-check 的 --timeout-ms 成为死配置
  // （stream-long 的 900000 永远不可能触发）。改为逐检查上限：从 check.args 的 --timeout-ms
  // 取该检查自己的预算，外加 60 s 编排余量；缺省仍 300000。
  const argIdx = check.args.indexOf('--timeout-ms')
  const perCheckMs = argIdx >= 0 ? Number(check.args[argIdx + 1]) : 0
  const spawnTimeoutMs = perCheckMs > 0 ? perCheckMs + 60000 : 300000
  const result = spawnSync(process.execPath, args, {
    cwd: repoRoot,
    env: sanitizedEnv(),
    encoding: 'utf8',
    timeout: spawnTimeoutMs,
    maxBuffer: 4 * 1024 * 1024,
  })
  const wallMs = Date.now() - started
  // 2026-12-02: 只留最后 4 行会吃掉最关键的第一行（如 Cannot find module），
  // 改成保留首行 + 末 3 行（中间省略）。
  const trimLines = (s, tail) => {
    const l = (s || '').trim().split('\n').filter(Boolean)
    if (l.length <= tail + 1) return l.join('\n')
    return [l[0], '…（省略 ' + (l.length - tail - 1) + ' 行）…', ...l.slice(-tail)].join('\n')
  }
  const stdoutTail = trimLines(result.stdout, 3)
  const stderrTail = trimLines(result.stderr, 3)
  if (result.error || result.status !== 0) {
    return {
      id: check.id,
      title: check.title,
      outPath,
      wallMs,
      passed: false,
      error:
        (result.error && String(result.error)) ||
        `runner exited ${result.status == null ? 'null' : result.status}`,
      stdoutTail,
      stderrTail,
      metrics: [],
    }
  }
  const summary = readSummary(outPath)
  if (!summary) {
    return {
      id: check.id,
      title: check.title,
      outPath,
      wallMs,
      passed: false,
      error: 'summary missing',
      stdoutTail,
      stderrTail,
      metrics: [],
    }
  }
  const metrics = check.metrics.map((m) => evaluateMetric(m, summary, host))
  // 2026-12-09 审查 finding 10：每行带 n（该指标原始样本数，能直接从 path 的段定位到 summary.n）
  // 与探针样本摘要，硬门禁红时无需本地重跑去诊断。样本来自 summary（30/15/3 各不同）。
  const sampleSizeOf = (metricPath) => {
    const parts = metricPath.split('.')
    // tools.read.p50 → summary.tools.read.n；renderer.p50 → summary.renderer.n；firstAnyDelta.p50 → n
    if (parts.length >= 3 && parts[0] === 'tools') {
      return summary?.tools?.[parts[1]]?.n ?? null
    }
    return summary?.[parts[0]]?.n ?? null
  }
  return {
    id: check.id,
    title: check.title,
    outPath,
    wallMs,
    passed: checkPassed(metrics),
    metrics: metrics.map((m) => ({ ...m, n: sampleSizeOf(m.path) })),
    // 首尾样本可见（截断到 40 个）——30 样本足够看完分布，又不会把 report.json 撑大
    samples: Object.fromEntries(
      Object.entries(summary)
        .filter(([, v]) => v && typeof v === 'object' && Array.isArray(v.samples))
        .map(([k, v]) => [k, v.samples.slice(0, 40)]),
    ),
  }
}

function printCheck(row) {
  console.log(`\n[${row.id}] ${row.title}（${Math.round(row.wallMs / 1000)} s）`)
  if (row.error) {
    console.log(`  FAIL 运行失败：${row.error}`)
    if (row.stderrTail) console.log(`  stderr: ${row.stderrTail.split('\n').slice(-1)[0]}`)
    return
  }
  for (const m of row.metrics) {
    const tag = { pass: 'PASS', fail: 'FAIL', skip: 'SKIP', info: 'INFO' }[m.status]
    console.log(`  ${tag} ${m.key.padEnd(38)} ${fmt(m.actual).padStart(6)}  ${m.limit}`)
  }
}

function main() {
  const opts = parseArgs(process.argv.slice(2))
  const selected = opts.only ? CHECKS.filter((c) => opts.only.split(',').includes(c.id)) : CHECKS
  if (!selected.length) throw new Error(`no checks matched --only ${opts.only}`)
  if (!existsSync(path.join(repoRoot, 'apps/desktop/dist/main/main.js'))) {
    throw new Error('apps/desktop/dist/main/main.js missing; run `npm run build` in apps/desktop')
  }
  mkdirSync(scratchDir, { recursive: true })
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const outDir = opts.outDir || path.join(scratchDir, `perf-gate-${stamp}`)
  mkdirSync(outDir, { recursive: true })

  if (opts.dryRun) {
    for (const check of selected) {
      const args = [path.join(__dirname, check.runner), ...check.args]
      console.log(`node ${path.relative(repoRoot, args[0])} ${args.slice(1).join(' ')}`)
    }
    return 0
  }

  console.log(
    `性能回归门 host=${opts.host} platform=${os.platform()} checks=${selected.map((c) => c.id).join(',')}`,
  )
  const rows = selected.map((check) => runCheck(check, opts.host, outDir))
  for (const row of rows) printCheck(row)

  const report = {
    type: 'perf-regression-gate',
    timestamp: new Date().toISOString(),
    host: opts.host,
    platform: os.platform(),
    release: os.release(),
    cpuModel: (os.cpus()[0] || {}).model || null,
    checks: rows,
    passed: rows.every((r) => r.passed),
    failedChecks: rows.filter((r) => !r.passed).map((r) => r.id),
    outDir,
  }
  const reportPath = path.join(outDir, 'report.json')
  writeFileSync(reportPath, JSON.stringify(report, null, 2) + '\n')
  console.log(
    `\nGATE ${report.passed ? 'PASS' : 'FAIL'} checks=${rows.length} failed=${report.failedChecks.length} report=${reportPath}`,
  )
  return report.passed ? 0 : 1
}

try {
  process.exit(main())
} catch (e) {
  console.error(String(e && e.stack ? e.stack : e))
  process.exit(2)
}
