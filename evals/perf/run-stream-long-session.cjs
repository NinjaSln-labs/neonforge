// 渲染器长流性能探针运行器（2026-12-02 新增）。
//
// 用法（仓库根）：
//   node evals/perf/run-stream-long-session.cjs [--rounds 40] [--chunks 60] [--out <path>]
//
// 通过 apps/desktop/playwright.perf.config.ts 启动 Vite + Chromium；
// 测试（apps/desktop/tests/perf/streamLongSession.perf.ts）在 mock bridge 下逐轮发送
// 60 块 ×约120字符的流，采样「每块提交到下一帧」的成本，比较前 1/3 与后 1/3。
//
// 输出一行 NF_STREAM_LONG_RESULT JSON；--out 给出时额外写一份带 type:'summary' 的 JSONL，
// 与 run-perf-regression-gate.cjs 的 readSummary 契约一致（可直接作为 check 使用）。
//
// 非人类、mock 上游：不测真实用户阅读节奏、不测网络/模型首 token。

const { spawn, execFileSync } = require('node:child_process')
const { mkdirSync, writeFileSync, appendFileSync, existsSync, readFileSync } = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const repoRoot = path.resolve(__dirname, '../..')
const desktopDir = path.join(repoRoot, 'apps/desktop')
const playwrightBin = path.join(desktopDir, 'node_modules/.bin/playwright')
const scratchDir = path.join(repoRoot, '.scratch/evals/perf')

function parseArgs(argv) {
  const opts = { rounds: 40, chunks: 60, timeoutMs: 900000, out: null }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--rounds') opts.rounds = Number(argv[++i])
    else if (a === '--chunks') opts.chunks = Number(argv[++i])
    else if (a === '--timeout-ms') opts.timeoutMs = Number(argv[++i])
    else if (a === '--out') opts.out = argv[++i]
    else throw new Error(`unknown arg ${a}`)
  }
  for (const k of ['rounds', 'chunks', 'timeoutMs']) {
    if (!Number.isFinite(opts[k]) || opts[k] <= 0) throw new Error(`invalid --${k}`)
  }
  return opts
}

function gitInfo() {
  try {
    return {
      commit: execFileSync('git', ['rev-parse', 'HEAD'], {
        cwd: repoRoot,
        encoding: 'utf8',
      }).trim(),
      dirty:
        execFileSync('git', ['status', '--porcelain'], { cwd: repoRoot, encoding: 'utf8' }).trim()
          .length > 0,
    }
  } catch {
    return { commit: null, dirty: null }
  }
}

function sanitizedEnv(extra) {
  const keep = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (/(KEY|SECRET|TOKEN|PASSWORD|CREDENTIAL|MAGPIE|OPENAI|ANTHROPIC)/i.test(key)) continue
    keep[key] = value
  }
  return { ...keep, ...extra }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2))
  mkdirSync(scratchDir, { recursive: true })
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const outPath = opts.out || path.join(scratchDir, `stream-long-${stamp}.jsonl`)
  mkdirSync(path.dirname(outPath), { recursive: true })

  const system = {
    platform: os.platform(),
    arch: os.arch(),
    kernel: os.release(),
    cpuModel: (os.cpus()[0] || {}).model || null,
    cpuCount: os.cpus().length,
    totalMemMB: Math.round(os.totalmem() / 1048576),
    loadAvg: os.loadavg().map((n) => Number(n.toFixed(2))),
  }
  const meta = {
    type: 'meta',
    timestamp: new Date().toISOString(),
    git: gitInfo(),
    system,
    options: opts,
  }
  appendFileSync(outPath, JSON.stringify(meta) + '\n')

  const started = Date.now()
  const result = await new Promise((resolve) => {
    // 必须显式指定测试文件：playwright.perf.config.ts 的 testDir 是 ./tests/perf，
    // 不指定会把 approval.perf.ts（20 轮审批往返，约 170 s）一并跑掉，
    // 门禁里表现为本项莫名耗时 174 s 且 exit 1（2026-12-02 实测）。
    const child = spawn(
      playwrightBin,
      ['test', '--config', 'playwright.perf.config.ts', 'streamLongSession.perf.ts'],
      {
        cwd: desktopDir,
        env: sanitizedEnv({
          NF_STREAM_ROUNDS: String(opts.rounds),
          NF_STREAM_CHUNKS: String(opts.chunks),
        }),
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    )
    let stdout = ''
    let stderr = ''
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      try {
        child.kill('SIGTERM')
      } catch {}
      setTimeout(() => {
        try {
          child.kill('SIGKILL')
        } catch {}
      }, 3000).unref()
    }, opts.timeoutMs)
    child.stdout.on('data', (d) => {
      stdout += d.toString()
      if (stdout.length > 300000) stdout = stdout.slice(-150000)
    })
    child.stderr.on('data', (d) => {
      stderr += d.toString()
      if (stderr.length > 100000) stderr = stderr.slice(-50000)
    })
    child.on('close', (code, signal) => {
      clearTimeout(timer)
      resolve({ exitCode: code, signal, timedOut, wallMs: Date.now() - started, stdout, stderr })
    })
    child.on('error', (err) => {
      clearTimeout(timer)
      resolve({
        exitCode: null,
        signal: null,
        timedOut,
        wallMs: Date.now() - started,
        stdout,
        stderr,
        error: String(err),
      })
    })
  })

  const line = result.stdout
    ? result.stdout
        .split('\n')
        .filter((l) => l.startsWith('NF_STREAM_LONG_RESULT '))
        .pop()
    : null
  let parsed = null
  if (line) {
    try {
      parsed = JSON.parse(line.slice('NF_STREAM_LONG_RESULT '.length))
    } catch {
      /* 解析失败按无结果处理 */
    }
  }

  const run = {
    type: 'run',
    timestamp: new Date().toISOString(),
    exitCode: result.exitCode,
    signal: result.signal,
    timedOut: result.timedOut,
    wallMs: result.wallMs,
    result: parsed,
    error: result.error || null,
    stderrTail: parsed ? null : (result.stderr || '').slice(-3000),
    stdoutTail: parsed ? null : (result.stdout || '').slice(-4000),
  }
  appendFileSync(outPath, JSON.stringify(run) + '\n')

  if (!parsed) {
    console.error('NO_RESULT')
    if (run.stderrTail) console.error(run.stderrTail)
    if (run.stdoutTail) console.error(run.stdoutTail)
    process.exit(1)
  }

  const summary = {
    type: 'summary',
    timestamp: new Date().toISOString(),
    git: meta.git,
    human: false,
    mode: 'mock-stream-long',
    rounds: parsed.rounds,
    chunksPerRound: opts.chunks,
    headFrameAvgMs: parsed.headFrameAvgMs,
    tailFrameAvgMs: parsed.tailFrameAvgMs,
    headFrameP95Ms: parsed.headFrameP95,
    tailFrameP95Ms: parsed.tailFrameP95,
    // 门禁断言用比值（后段/前段）——绝对帧时间跨机器不可比，比值可移植。
    tailOverHeadFrameAvg: +(parsed.tailFrameAvgMs / parsed.headFrameAvgMs).toFixed(3),
    tailOverHeadFrameP95: +(parsed.tailFrameP95 / parsed.headFrameP95).toFixed(3),
    headLongFrames: parsed.headLong,
    tailLongFrames: parsed.tailLong,
    tailLocalStorageKB: parsed.tailLsKB,
    outPath,
  }
  appendFileSync(outPath, JSON.stringify(summary) + '\n')
  writeFileSync(
    outPath.replace(/\.jsonl$/, '-summary.json'),
    JSON.stringify(summary, null, 2) + '\n',
  )
  console.log('SUMMARY ' + JSON.stringify(summary))
}

main().catch((err) => {
  console.error(String(err && err.stack ? err.stack : err))
  process.exit(1)
})
