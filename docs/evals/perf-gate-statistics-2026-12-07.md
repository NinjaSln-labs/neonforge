# perf-gate 统计口径评估（2026-12-07）

> 性质：只改**门禁自身的统计口径**，不改产品代码、不就阈值调参。阈值仍是回归上限，不是 SLO。
> 触发：P3b 收口期间 `tools.bash.p95` 在 CI 上两次假红（251.9 / 257.9 ms，限 75），同提交 rerun 正常。

## 证据（全部来自 CI 实测数据）

### 1. `tools.*.p95` 的尾部尖刺不是产品回归

- 30 样本时 p95 索引 = `floor(0.95×30) = 28`（第 29 名），按理「1 个离群值不再决定结果」——
  2026-12-02 的修正结论曾以此为据。
- 但实测出现**两个尖刺同时进尾部**：run 47561784683 attempt-1 `tools.bash.p95 = 257.9 ms`，
  同提交 attempt-2 rerun 为 **5.4 ms**；run 47559449121 attempt-1 = **251.9 ms**，attempt-2 = 3.4 ms。
  同一提交、同一 runner 池、零代码差异。
- 全量分布（2026-12-03 起 63 个 CI run 的 `tools.bash.p95`）：常态 3–8 ms，偶发 12/16/21/24 ms，
  两次 250+ ms。250 ms 的尖刺意味着 ~0.5 s 级抢占两次命中尾部——不是 bash 工具本身变慢。
- 同形状另一例：run 47507422274 attempt-1 `tools.read.p95 = 163.9 ms`（限 60），attempt-2 = 4.9 ms。

### 2. `gate.firstToken.rendererP95` 只有 3 个样本，p95 恒为 max

- renderer 首文本每个 run 只测 1 次（`first-token-renderer.cjs` 在 `first-token.cjs` 中最后调用一次），
  `--runs 3` ⇒ **n = 3**；`floor(0.95×3) = 2` = 末位 ⇒ p95 就是 max。
- run 47509481744 attempt-1 = **2324.2 ms**（限 1500），attempt-2 rerun 同提交 = **107 ms**。
- 全量分布：常态 90–135 ms，偶发 197.9 / 944.2 / **1090.1**（后两例低于旧阈值 1500 未红，只是没戳穿而已）。

### 3. `gateway.firstToken.p95` 同类（尚未假红）

- `--runs 3 --iterations 5` ⇒ n = 15；`floor(0.95×15) = 14` = 末位 ⇒ p95 也是 max。
- 历史值常态 4–20 ms（限 100），未出过红；与 renderer 同形状，一并改口径。

### 4. 诊断时读取报告的方式

- CI artifact（`perf-gate-report`）只含 `report.json`（判定后的指标行），不含探针原始样本；
  attempt-1 的 artifact 与 attempt-2 同名分别保留，可按 `created_at` 区分。attempt-1 的日志
  需用 jobs API 单独抓取（`gh run view --log` 只给当前 attempt）。
- 30 样本的原始分布本地可复现：`node evals/perf/run-tool-benchmark.cjs --runs 3 --iterations 30 --warmup 5`
  （`.scratch/evals/perf/tools-*.jsonl` 的 `run` 行含 `samples`）；CI artifact 不保留它们，故按 run 级
  p95 分布（上表）判断。

## 结论与修正

| 检查项      | 指标                             | 修正前                    | 修正后                         |
| ----------- | -------------------------------- | ------------------------- | ------------------------------ |
| startup     | readyScreenMs / workingSet / PSS | median（2026-12-02 已改） | 不变                           |
| tools       | read/search/write/edit/bash      | p95 门控                  | **p50 门控**；p95 降 INFO      |
| first-token | gateway                          | p95 门控（n=15=max）      | **p50 门控**；p95 降 INFO      |
| first-token | renderer                         | p95 门控（n=3=max）       | **p50 门控**；p95 降 INFO      |
| stream-long | tail/head avg、p95 比值          | 比值门控                  | **不变**（比值型、历史未假红） |

- 判定核心抽到 `evals/perf/perf-gate-config.cjs`（`CHECKS` / `evaluateMetric` / `checkPassed`），
  `run-perf-regression-gate.cjs` 只保留运行编排。
- 新增 `info: true` 指标状态：照常打印 `INFO` 行、汇总进报告，但**不参与判定**。
- 阈值不调（同平台同探针形状、2–4 倍余量保持）；p50 阈值沿用原 p95 阈值——中位数通常低一个数量级，
  阈值不变意味着「整体变慢」仍会红，只是单个尖刺不再打穿。

### 负对照（ADR-012）

全部实做于 `evals/perf/test/perf-gate-config.test.mjs`（node:test，11 例）：

- 把 tools 门控临时还原成 p95 → 5 例转红（`tools 门控指标是 p50` / `bash p50 形状` / `p50 超限` /
  `p95 为 INFO` / `CI 放宽`）；恢复后 11/11 绿。
- 用例直接复刻 CI 实测形状：`{ p50: 4.1, p95: 257.9 }` → pass；`{ p50: 80 }` → fail；
  `{ p50: 112, p95: 2324.2 }` → pass；`{ p50: 2000 }` → fail。
- CI 的 eval 步骤新增 `node --test evals/perf/test/*.test.mjs`（语法 + Prettier 之外第三条）。

## 验证

| 项                                                      | 结果                                       |
| ------------------------------------------------------- | ------------------------------------------ |
| `node --test evals/perf/test/*.test.mjs`（Linux / Mac） | 11/11 pass（两平台）                       |
| node --check（三个改动文件）                            | 干净                                       |
| Prettier（evals/**）                                    | 合规                                       |
| 本地门禁（Linux）                                       | **4/4 PASS**；p50 + INFO 行输出正确        |
| CI perf-gate（PR #262，push + PR 双 run）               | **4/4 PASS ×2**；`node --test` 11/11       |
| Mac 门禁（`--host darwin`）                             | **4/4 PASS**（PSS 正确 SKIP；INFO 行正常） |
| 三 tsconfig / L1 / ESLint / Prettier                    | CLEAN / 1305·107 / 0 error / 绿            |

CI 实测新口径输出（run 47710146811）：
`tools.*.p50` 1.1–4.9 ms 全绿；`tools.bash.p50 4.9 ≤ 75` 而同日 `tools.bash.p95 15.5` 进 INFO；
`gate.firstToken.rendererP50 98.6 ≤ 1500`（P95 131.6 INFO）。Mac（darwin）：
`rendererP50 784.3 ≤ 2500`、`bash.p50 76.7 ≤ 300`，均有余量。

## 多轮复采（2026-12-09）：修正有效性的独立验证

观察期靠提交驱动，12-06 之后仓库无新提交 → 为补充分布数据，主动复采两处：

### 本地 10 轮（`--only tools,first-token`，干净环境 load≈0）

全部 PASS，零假红。**run-7 独立复现了假红形状**：`rendererP95 = 3247 ms`（旧阈值 1500 必红），
同轮 `rendererP50 = 134 ms` → 新口径正确放行。这正是「单个尖刺进尾部」的实锤样本。

| 指标                     | n   | min   | median | max        |
| ------------------------ | --- | ----- | ------ | ---------- |
| `rendererP50`（门控）    | 10  | 131.7 | 134.2  | 141.0      |
| `rendererP95`（INFO）    | 10  | 133.2 | 135.7  | **3247.0** |
| `tools.bash.p50`（门控） | 10  | 8.8   | 9.0    | 9.6        |
| `tools.bash.p95`（INFO） | 10  | 9.3   | 9.8    | 13.0       |

### CI 3 轮（`workflow_dispatch` on main `778ee7c`，run 48239342732 / 48239362908 / 48239368192）

全部 **success**（4/4 PASS ×3）。三采样里又捕获两次尾部尖刺：`tools.write.p95 = 67.7`（同轮 P50 4.4，
15 倍差）与 `rendererP95 = 574.7`（同轮 P50 111.1）——两者都落在 INFO，不参与判定。

| 指标                               | n   | min   | median | max       |
| ---------------------------------- | --- | ----- | ------ | --------- |
| `rendererP50`（门控）              | 3   | 108.3 | 111.1  | 122.2     |
| `rendererP95`（INFO）              | 3   | 109.7 | 112.4  | **574.7** |
| `tools.write.p50`（门控）          | 3   | 3.9   | 4.4    | 5.3       |
| `tools.write.p95`（INFO）          | 3   | 6.6   | 9.3    | **67.7**  |
| `startup.cold.readyScreenMsMedian` | 3   | 523.9 | 668.6  | 683.1     |
| `stream.long.tailOverHeadFrameAvg` | 3   | 1.0   | 1.0    | 1.0       |

结论：p50 门控在 13 轮复采（10 本地 + 3 CI）中**零假红**，同时真实尖刺仍被 INFO 行如实记录；
修正的有效性与「尖刺进尾部是常态而非偶发」的判断均得到独立数据支持。
`.scratch/evals/perf/multi-run-{local,ci}/`（报告 + 日志，不入库）。

## 转硬门禁决定（2026-12-09，观察期提前结束）

多轮复采数据到位后，观察期要回答的问题已经答清，无需等到 ≈12-16：

| 证据                                              | 数值                                                                            |
| ------------------------------------------------- | ------------------------------------------------------------------------------- |
| 修正前（12-02～12-05，约 63 个 CI run）           | 5 次指标假红 ≈ **8% 的 run 会假红**                                             |
| 修正后（12-06～12-09，12 个 CI run + 本地 10 轮） | **0 假红**（含 3 次尖刺进尾部，均由 p50 放行）                                  |
| 余量                                              | CI 实测 p50 距阈值 10 倍+（renderer 108–122 vs 限 1500；bash 4.6–5.2 vs 限 75） |
| 修正后环境性失败（runner/构建）                   | 0 次 / 12 run                                                                   |

**决策**：删除 qa.yml 里的 `continue-on-error: true` → perf-gate 失败即阻塞合并。
依据是结构性结论：tools/first-token 的 p50 门控样本量为 30/15，单个/少量抢占尖刺落在中位数之外，
不可能触发假红——与样本量无关，更长观察窗口不会改变判断。**例外（2026-12-09 审查 finding 7）**：
renderer 只有 3 样本，中位数是第 2 名——**两个尖刺同时出现仍可打穿**（按历史数据估算 §1 内概率
约 0.2–0.5%，且 1 次 renderer 错误会让 n 降到 2、中位数退化为 larger-of-two）。本轮已加
`first-token.renderer.n == 3` 门控（样本不足即红，防退化）；两个尖刺的场景按「先重跑一次再定性」
惯例处理。环境性 flake 的兜底惯例：若 perf-gate 单红而 quality 绿且代码未触性能路径，
先重跑一次再定性（写入 qa.yml 注释与 CONTRIBUTING）。

**灵敏度边界（2026-12-09 审查 finding 8）**：p50 阈值沿用原 p95 限值，CI 实测余量 7–14 倍——
**均匀 2 倍级变慢会静默通过**（原「整体变慢仍会红」的说法过强，已更正）。门禁定位是抓断崖回归，
不是 SLO；当前最灵敏的检查是 stream-long 比值（1.5 倍）与 startup 工作集（≈2.1 倍）。

## 遗留判断（未做，如实记录）

- **p95 恢复门控的条件**：若将来某类指标需要尾部保证（如「99% 请求 < X」），正确做法是**扩样本**
  （n > 20 才有第 n-2 名的 p95）或改用「单次上限 max」兜底（startup 已有先例），而不是在 3/15/30
  样本上继续用 p95。p95 值继续以 INFO 行积累分布，为将来决策提供数据。**2026-12-09 补**：startup 的
  两个 INFO p95 行（`cold.readyScreenMsP95` / `cold.totalPssMBP95`）已补上——此前启动尾部信号完全不可见。
- **审查修正（2026-12-09，perf-gate-config 与编排）**：非数值/负数实际值 fail-closed；缺阈值 fail-closed
  （新增工具零覆盖不再静默 skip）；`checkPassed([])` 真空通过修复；renderer 样本数门控 `n==3`；
  逐检查超时预算（原统一 300 s 让 stream-long 900 s 成死配置，step 预算 15 min < 最坏和，已改 25 min）；
  报告行带 `n` 与截断样本（硬门禁红时可事后诊断，无需本地重跑）。
