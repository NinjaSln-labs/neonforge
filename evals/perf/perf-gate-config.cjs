// 性能回归门的配置与判定核心（从 run-perf-regression-gate.cjs 抽出，便于纯函数单测）。
//
// 2026-12-07 统计口径评估结论：
//   · 门控一律用**有统计意义**的统计量。n ≤ 20 时 p95 索引 = n-1（末位）= max：
//     CI 2 核共享 runner 上一次抢占尖刺就能打穿阈值（实测 tools.bash.p95 251.9 / 257.9 ms，
//     同一提交 rerun 回落 3–7 ms；rendererP95 2324 ms，rerun 107 ms）。
//   · tools / first-token 有中位数可用：30 样本的中位数是第 15/16 名，3 个 renderer 轮次
//     的中位数是第 2 名——单个离群值打不穿。门控改中位数。
//   · p95 仍保留为 INFO 行：继续在 CI 报告里积累分布，为将来恢复 p95 门控提供依据。
//
// 阈值来自 2026-11-22/23 基线（当时按 p95 口径留 2–4 倍余量）；改用 p50 门控后余量实际扩大到
// 7–14 倍（CI 实测 p50 2–5 ms vs 限 40–100），意味着**均匀 2 倍级变慢会静默通过**——门禁定位仍是
// 「抓断崖回归」而非 SLO。只在同平台同探针形状下使用。
// absolute: true 的指标是**绝对量**（时间/内存），CI 2 核共享 runner 必然比本地慢，
// 在 CI 模式下按 NF_PERF_CI_FACTOR（默认 1.5）放宽。比值型指标跨机器可比，不放宽。

const TOOLS = ['read', 'search', 'write', 'edit', 'bash']

// 工具阈值单一来源：新增/改名工具必须 TOOLS 与两张表同时更新——阈值缺项时 evaluateMetric
// 现在 fail-closed（'阈值缺失' 红），不再静默 skip（2026-12-09 审查 finding 4）。
const TOOL_LIMITS = {
  linux: { read: 40, search: 40, write: 100, edit: 100, bash: 50 },
  darwin: { read: 300, search: 300, write: 800, edit: 800, bash: 300 },
}

const CHECKS = [
  {
    id: 'startup',
    title: '冷启动与空载内存',
    runner: 'run-startup-benchmark.cjs',
    // 2026-12-02：--cold 3 时 p95 索引 = 2 = 末位，p95 恒等于 max——CI 上单个被抢占的
    // 慢启动就会打穿阈值（a43d6a9 run 实测 readyScreenMsP95 3904 ms，同一代码另一次 1104 ms）。
    // 冷启动太贵，不能靠加样本让 p95 有统计意义（21 个才排到第 n-2 名）。改为：
    //   · 门禁看**中位数**（3 个样本的 median 是第 2 名，单个离群值打不穿）
    //   · 2026-12-09：p95（3 样本=真实 max）以 INFO 行报告——原先完全不可见，
    //     极端慢启动（如 15 s）会让中位数门禁全绿却毫无记录
    args: ['--cold', '3', '--warm', '2', '--timeout-ms', '45000'],
    metrics: [
      { key: 'startup.cold.ok', path: 'cold.ok', equals: 3 },
      { key: 'startup.warm.ok', path: 'warm.ok', equals: 2 },
      {
        // 门禁用中位数（有统计意义）；p95 只在 3 样本时等于 max，留作参考不作门禁。
        key: 'startup.cold.readyScreenMsMedian',
        path: 'cold.readyScreenMsMedian',
        absolute: true,
        max: { linux: 2000, darwin: 4000 },
      },
      {
        key: 'startup.cold.totalWorkingSetMBMedian',
        path: 'cold.totalWorkingSetMBMedian',
        absolute: true,
        max: { linux: 900, darwin: 700 },
      },
      {
        key: 'startup.cold.totalPssMBMedian',
        path: 'cold.totalPssMBMedian',
        absolute: true,
        max: { linux: 600 },
        allowNull: true, // macOS 无 PSS
      },
      {
        // 2026-12-09 审查 finding 6：启动尾部信号原先完全不可见——中位数门禁对
        // 「一次 15 s 的极端慢启动」全绿。p95（3 样本即 max）以 INFO 行如实记录。
        key: 'startup.cold.readyScreenMsP95',
        path: 'cold.readyScreenMsP95',
        info: true,
      },
      {
        key: 'startup.cold.totalPssMBP95',
        path: 'cold.totalPssMBP95',
        info: true,
      },
    ],
  },
  {
    id: 'tools',
    title: '主进程 ToolRegistry',
    runner: 'run-tool-benchmark.cjs',
    // 2026-12-02：原 --iterations 20 --warmup 3 —— 20 样本时 p95 索引 = 19 = max，
    // 单个冷启动离群值（CI 上 read 441ms）直接决定 p95，指标失去统计意义。
    // 30 样本 p95 = 第 29 名，warmup 提到 5 进一步压冷启动。
    // 2026-12-07：即便如此 1 个抢占尖刺仍能进 p95 尾部（bash 两次假红）→ 门控改 p50（第 15 名），p95 降 INFO。
    args: ['--runs', '1', '--iterations', '30', '--warmup', '5', '--timeout-ms', '180000'],
    metrics: [
      { key: 'tools.ok', path: 'ok', equals: 1 },
      ...TOOLS.flatMap((name) => [
        {
          key: `tools.${name}.p50`,
          path: `tools.${name}.p50`,
          absolute: true,
          // 单表按工具名（与 TOOLS 同源）——阈值缺项时 evaluateMetric fail-closed 报红
          max: { linux: TOOL_LIMITS.linux[name], darwin: TOOL_LIMITS.darwin[name] },
        },
        {
          // p95 仅供参考：不进判定（尾部尖刺是 runner 抢占，不是产品回归信号）。
          key: `tools.${name}.p95`,
          path: `tools.${name}.p95`,
          info: true,
        },
        { key: `tools.${name}.failureCount`, path: `tools.${name}.failureCount`, equals: 0 },
      ]),
    ],
  },
  {
    id: 'first-token',
    title: 'mock 上游首 token 与渲染器可见正文',
    runner: 'run-first-token-benchmark.cjs',
    args: [
      '--mode',
      'mock',
      '--delay-ms',
      '0',
      '--runs',
      '3',
      '--iterations',
      '5',
      '--warmup',
      '1',
      '--timeout-ms',
      '45000',
    ],
    metrics: [
      { key: 'first-token.ok', path: 'ok', equals: 3 },
      { key: 'first-token.failureCount', path: 'failureCount', equals: 0 },
      // 2026-12-09 审查 finding 2：renderer 每 run 只测 1 次，错误不进 ok/failureCount——
      // 1/3 错误时 n=2，中位数退化为 larger-of-two（尖刺又能决定生死）；门控样本数必须有下限。
      { key: 'first-token.renderer.n', path: 'renderer.n', equals: 3 },
      {
        // 15 样本（3 run × 5 iteration）的中位数是第 7 名；p95 在同一样本量下仍是末位。
        key: 'gate.firstToken.gatewayP50',
        path: 'firstAnyDelta.p50',
        absolute: true,
        max: { linux: 100, darwin: 300 },
      },
      { key: 'gate.firstToken.gatewayP95', path: 'firstAnyDelta.p95', info: true },
      {
        // renderer 每 run 只测 1 次（3 样本）：p95 恒为 max，2026-12-05 实测 2324 ms 假红
        // （rerun 同提交 107 ms）。3 样本的 median 是第 2 名，单次瞬断打不穿。
        key: 'gate.firstToken.rendererP50',
        path: 'renderer.p50',
        absolute: true,
        max: { linux: 1000, darwin: 2500 },
      },
      { key: 'gate.firstToken.rendererP95', path: 'renderer.p95', info: true },
    ],
  },
  {
    id: 'stream-long',
    title: '渲染器长流帧成本（前后段对比）',
    runner: 'run-stream-long-session.cjs',
    args: ['--rounds', '40', '--chunks', '60', '--timeout-ms', '900000'],
    metrics: [
      // 2026-12-02 新增：此前门禁只覆盖主进程/启动路径——渲染器在长会话中的帧成本无任何门禁。
      // 这一项断言的是**不劣化**（后段 vs 前段），不是绝对帧率：CI runner 的绝对帧时间必然
      // 比本地差，但「随消息数增长而劣化」是可移植的回归信号。
      // 比值型指标不放宽 CI 系数；p95 比值的分母是单次运行的 p95，历史上未假红，保持门控。
      { key: 'stream.long.rounds', path: 'rounds', equals: 40 },
      {
        key: 'stream.long.tailOverHeadFrameAvg',
        // 由 runner 的 summary 提供（已算好比值，避免这里重复实现除法）
        path: 'tailOverHeadFrameAvg',
        max: { linux: 1.5, darwin: 1.5 },
      },
      {
        key: 'stream.long.tailOverHeadFrameP95',
        path: 'tailOverHeadFrameP95',
        max: { linux: 1.5, darwin: 1.5 },
      },
    ],
  },
]

function getPath(obj, dotted) {
  let cur = obj
  for (const part of dotted.split('.')) {
    if (cur == null) return undefined
    cur = cur[part]
  }
  return cur
}

// 判定单条指标。语义：
//   info: true        → 只报告，永不 fail（status 'info'）
//   缺失              → fail（'指标缺失'），allowNull+darwin 时 skip（平台不提供）
//   equals            → pass/fail
//   max[host]         → 绝对量在 CI 模式 ×NF_PERF_CI_FACTOR（仅 absolute）
//   max[host] 缺省    → skip（平台无阈值）
function evaluateMetric(metric, summary, host, env = process.env) {
  const actual = getPath(summary, metric.path)
  const base = { key: metric.key || metric.path, path: metric.path, actual }
  if (metric.info) {
    return { ...base, status: 'info', limit: '参考（不进判定）' }
  }
  if (actual == null) {
    if (metric.allowNull && host === 'darwin') {
      return { ...base, status: 'skip', limit: 'n/a（平台不提供）' }
    }
    return { ...base, status: 'fail', limit: 'missing', reason: '指标缺失' }
  }
  if (metric.equals !== undefined) {
    return {
      ...base,
      limit: `== ${metric.equals}`,
      status: actual === metric.equals ? 'pass' : 'fail',
    }
  }
  // 2026-12-09 审查 finding 1：非有限数值 fail-closed（'4.1'/true/[]/负数此前会静默 pass）
  if (typeof actual !== 'number' || !Number.isFinite(actual) || actual < 0) {
    return {
      ...base,
      status: 'fail',
      limit: 'n/a',
      reason: `非有限数值（${typeof actual}${typeof actual === 'number' ? ' ' + String(actual) : ''}）`,
    }
  }
  const limits = metric.max || {}
  const limit = limits[host]
  if (limit == null) {
    // 2026-12-09 审查 finding 4：配置缺阈值以前静默 skip（新增工具零覆盖也全绿）——改 fail-closed
    return { ...base, status: 'fail', limit: 'n/a', reason: `阈值缺失（${host}）` }
  }
  // 2026-12-02 CI 接入：CI runner 是 2 核共享虚拟机，冷启动/内存/工具 I/O 的绝对值必然高于本地。
  // 用 NF_PERF_CI=1 放宽为 NF_PERF_CI_FACTOR 倍（默认 1.5）——只放宽 metric.absolute 显式标注的指标；
  // 比值型指标（如 stream-long 的 tail/head）跨机器可比，不放宽。
  const ciFactor = parseFloat(env.NF_PERF_CI_FACTOR || '1.5')
  const effective =
    env.NF_PERF_CI === '1' && metric.absolute && Number.isFinite(ciFactor) && ciFactor > 1
      ? limit * ciFactor
      : limit
  if (effective === limit) {
    return { ...base, limit: `<= ${limit}`, status: actual <= limit ? 'pass' : 'fail' }
  }
  return {
    ...base,
    limit: `<= ${effective}（CI ×${ciFactor}，基准 ${limit}）`,
    status: actual <= effective ? 'pass' : 'fail',
  }
}

// 一项检查是否通过：任何非 pass / 非 skip / 非 info 的指标都算失败；空指标数组视为失败
// （2026-12-09 审查 finding 4：metrics 被误清空时 `every` 真空通过）。
function checkPassed(metrics) {
  if (!Array.isArray(metrics) || metrics.length === 0) return false
  return metrics.every((m) => m.status !== 'fail')
}

module.exports = { CHECKS, evaluateMetric, getPath, checkPassed, TOOLS, TOOL_LIMITS }
