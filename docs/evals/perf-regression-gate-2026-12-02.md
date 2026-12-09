# 性能回归门复测（2026-12-02）

> 性质：同平台同探针的纵向复测。阈值仍是回归上限，不是 SLO。
>
> **收口注（2026-12-07）**：本文的 p95 门控结论已被 `perf-gate-statistics-2026-12-07.md` 修订——
> 「30 样本 p95 有统计意义」的假设被 CI 实测证伪半步（两个抢占尖刺可同时进尾部造成假红），
> tools / first-token 的门控指标已改中位数（p50），p95 降为 INFO 参考。文中历史数据保留原样。
>
> **收口注（2026-12-09）**：本文「`continue-on-error: true`（观察期 2–3 周）」的设计陈述已废弃——
> 观察期提前结束，perf-gate 已转硬门禁（PR #263，main `e40b523`）。判定依据与兜底惯例见
> `perf-gate-statistics-2026-12-07.md`「转硬门禁决定」节。

## 触发与结论

对 main `b10c412` 跑 `node evals/perf/run-perf-regression-gate.cjs`，首轮出现 **1 项 FAIL**：

```
FAIL tools.search.p95        null  missing
FAIL tools.search.failureCount  23  == 0
```

根因**不是产品性能**，而是两件事叠加：

1. **探针缺陷**：`evals/perf/tool-execution.cjs` 只调 `initTools()`，没调 `initPlugins()`——
   `code-rag` 扩展未注册，`search` 每次都以「未知扩展：code-rag」失败。
   生产启动路径是 `registerIpc()`（首行 `initPlugins()`）→ `initTools()`，探针漏了第一步。
2. **产品缺陷**（随之暴露）：`TOOL_DEFS` 静态，`search` 在扩展不可用时仍暴露给模型。

两者已在 PR #237 修复。修复后：

| 项           | 结果                        |
| ------------ | --------------------------- |
| 性能门       | **PASS 3/3**（0 失败）      |
| `search` p95 | **8.66 ms**，failureCount 0 |
| L1 / L3      | 1201/101 文件 · 132 passed  |

## 冷启动复测（WSL2 + xvfb，干净环境 load 0.04）

| 指标                       | 本次（5 次冷启动） | 2026-11-22 基线 | 判定 |
| -------------------------- | ------------------ | --------------- | ---- |
| `ready_screen` 中位        | **473.0 ms**       | 448.8 ms        | 持平 |
| `ready_screen` p95         | **479.4 ms**       | 512.4 ms        | 持平 |
| `did_finish_load` 中位     | 439.5 ms           | —               | —    |
| `app_ready` 中位           | 163.1 ms           | —               | —    |
| 工作集中位                 | 521.1 MB           | 515 MB          | 持平 |
| PSS 中位                   | 274.8 MB           | 273 MB          | 持平 |
| IPC `config.hasKey` 中位   | 0.2 ms             | —               | —    |
| 热启动 `ready_screen` 中位 | 412.5 ms           | —               | —    |

**无性能回归。**

### 一次险些误判的记录（教训）

首次复测（此前刚跑过 L3 与性能门，系统并发负载高）得到 `ready_screen` p95 **637 ms**，
看起来比基线慢 25%。改在 `load average 0.04` 的干净环境重跑 5 次，p95 回到 **479 ms**。

> 与 2026-12-01「并发重型测试让 L3 假红」是同一类问题：**测量必须避开并发负载**，
> 单次结果不足以定性，干净环境重复测量才可信。

## 仍未做（如实记录）

- ~~性能门**未接入 CI**~~ → **2026-12-02 已接入**，见下节。
- 长会话内存、首 token 两项本轮未重测（探针未改动，仅 search 路径受影响）。

---

# 第二轮：接入 CI + 新增渲染器长流检查（2026-12-02，PR #243）

## 先做的诊断：确认现有性能问题清单

在动手接 CI 前，先把「怀疑的性能问题」逐项**实测证伪或证实**，避免拿猜测当需求：

| 怀疑项                               | 实测结果                                                                     | 结论             |
| ------------------------------------ | ---------------------------------------------------------------------------- | ---------------- |
| 长会话内存 +116 MB PSS 回归          | 同日重建基线 commit 对照跑，曲线逐点重合                                     | **环境差异**     |
| `saveSession` 全量序列化随消息数变慢 | 100 条消息序列化 ≈ 0.5 ms                                                    | 非瓶颈           |
| 每 chunk 全量重渲染导致帧成本劣化    | 40 轮 × 60 块实测 16.5 → 16.8 ms（后/前 1.02），零长帧                       | **非回归**       |
| timeline `outbox.drain()` 逐条重写   | 跑真实 `dist/main/timelineOutbox.js`：backlog 500 在**一次** writeAll 内清完 | 我此前的推断错误 |

真实的、值得管的东西是**覆盖率缺口**：性能门只覆盖主进程/启动路径，渲染器长会话路径完全没门禁。
这就是下节 `stream-long` 的由来。

## 新增第 4 项检查：`stream-long`

- 探针：`apps/desktop/tests/perf/streamLongSession.perf.ts`，mock bridge 下逐轮发送 60 块 × ~120 字符流，
  采样「每块提交到下一帧」的帧成本，比较前 1/3 与后 1/3。
- 断言是**不劣化**（后段/前段 ≤ 1.5 倍），不是绝对帧率——绝对帧时间跨机器不可比，比值可移植。
- 首次接入时出现「门禁内 174 s / exit 1、单跑 10 s」的异常：根因是 runner 未指定测试文件，
  `playwright.perf.config.ts` 的 `testDir: ./tests/perf` 把 `approval.perf.ts`（20 轮审批往返 ≈ 170 s）
  一并跑掉。显式指定 `streamLongSession.perf.ts` 后，门禁总耗时 **174 s → 23 s**，帧指标不变。

## CI 接入（`perf-gate` job）

- `continue-on-error: true` —— **先观察 2–3 周积累 CI 分布，再决定是否变硬**。理由：本地 12 核与
  CI 2 核共享 runner 的冷启动/内存绝对值不可比，直接硬门禁会天天假红，反而让人忽略真正回归。
- CI 模式（`NF_PERF_CI=1`）绝对量阈值放宽 ×1.5（`NF_PERF_CI_FACTOR` 可调）；比值型指标不放宽。
- 本地门禁成本：**约 23 s**（startup 6 + tools 2 + first-token 3 + stream-long 10–13）。
- CI 首跑教训：4 项检查全部 `runner exited 1`、0–23 ms 内失败——`npm ci` 没下载 Electron 二进制
  （35 s 内完成、无下载日志），探针执行 `dist/electron` 立即崩溃。修复：显式 `node node_modules/electron/install.js`，
  并把门禁的 stderr 保留策略从「末 4 行」改为「首行 + 末 3 行」（原来 `Cannot find module` 首行被吃掉）。
  同时补 `npx playwright install --with-deps chromium`（stream-long 走 Vite + Chromium，runner 无浏览器缓存）。

### 第二轮 CI 运行（修完环境后）

**3/4 通过**——startup / first-token / stream-long 全绿，连渲染器长流在 CI 上也过了
（tail/head 1.018 / 1.099，远低于 1.5；说明「随消息数劣化」的回归信号在 2 核 runner 上同样可测）。
唯一失败 `tools.read.p95 = 441.9 ms`（限值 40）。两层根因：

1. **CI 放宽名单靠 `metric.path` 白名单**——`tools.*.p95` 漏标，绝对量指标没被放宽。
   这种「靠字符串匹配判断语义」的设计新增指标必漏，改为**每条指标显式 `absolute: true`**（白名单删除）。
2. **20 样本时 p95 实际等于 max**（索引 `floor(0.95×20)=19` 是排序后最后一个）——单个冷启动离群值
   直接决定 p95，指标失去统计意义。改为 `--iterations 30`（p95 变第 29 名）+ `--warmup 5`。

> 教训：**样本量不足时 p95 退化成 max**——门禁指标必须先确认分位数的索引不是末位，
> 否则一个冷启动值就能把门禁变成随机红灯。

### 第三轮 CI 运行（修完 p95 后）：**4/4 全部通过**

`perf-gate: completed success`。CI 实测数据：

| 检查        | 耗时   | 关键指标                                                        |
| ----------- | ------ | --------------------------------------------------------------- |
| startup     | 7.0 s  | working set 628.7 MB（限 1350）、PSS 301.6 MB（限 900）         |
| tools       | 2.0 s  | `read.p95` **4.57 ms**（限 60）——修前 441.9，证实是冷启动离群值 |
| first-token | 3.5 s  | gateway p95 8.51 ms（限 150）、renderer p95 102.6 ms（限 1500） |
| stream-long | 12.3 s | tail/head **1.011 / 1.118**（限 1.5）                           |

`tools.bash.p95` 62.3 ms（限 75）是 CI 上最贴近阈值的项——2 核 runner 上 bash 进程启动成本高，
后续观察是否需要在 CI 模式给 bash 单独的放宽系数。

### Mac（darwin）复验：**4/4 全部通过**

合并后在 Mac（`ssh mac`）同步 `a43d6a9`、`npm run build` + `node node_modules/electron/install.js` 后跑
`node evals/perf/run-perf-regression-gate.cjs --host darwin`：

| 检查        | 耗时 | 关键指标                                                                                    |
| ----------- | ---- | ------------------------------------------------------------------------------------------- |
| startup     | 12 s | ready screen 1374 ms（限 4000）、working set 315 MB（限 700）、PSS **SKIP**（macOS 无 PSS） |
| tools       | 24 s | read 83.8 / search 87.0 / write 271.1 / edit 221.0 / bash 78.7 ms（darwin 阈值 300–800）    |
| first-token | 9 s  | gateway p95 5.4 ms（限 300）、renderer p95 722.7 ms（限 2500）                              |
| stream-long | 13 s | tail/head **1.0 / 1.0**（限 1.5）                                                           |

`allowNull` 在 darwin 上把 PSS 正确判为 SKIP——与 designed 的平台差异处理一致。

> 一处操作教训：直接 `ssh mac 'node ...'` 跑长任务时，若 ssh 会话超时断开，远端进程随之被杀，
> 日志只剩第一行、看起来像「卡在 startup」。改用 `nohup node ... &` 脱离会话后正常跑完。
> 判断远端长任务成败要看整条日志链路，不能只看残留文件末尾。

## 本轮验证

| 项                 | 结果                                               |
| ------------------ | -------------------------------------------------- |
| 门禁（本机 Linux） | **PASS 4/4**，连跑 3 次 21.8 / 23.4 / 23.8 s       |
| 门禁（CI Linux）   | **PASS 4/4**（run 46876172601，perf-gate success） |
| 门禁（Mac darwin） | **PASS 4/4**（PSS 按平台 SKIP）                    |
| L1                 | 1201 passed（101 文件）                            |
| L3 interaction     | 133 passed / 3 skipped                             |
| ESLint             | 0 errors（7 个既有 warning）                       |
| Prettier           | 全部合规                                           |
| 三份 tsconfig      | 默认 / main / tests 全部干净                       |

全部 mock、`human=false`：不测真实用户节奏、不测网络/模型首 token。
