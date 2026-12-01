# 性能回归门复测（2026-12-02）

> 性质：同平台同探针的纵向复测。阈值仍是回归上限，不是 SLO。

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

- 性能门**未接入 CI**：需要 xvfb + Electron 环境，且本仓已记录过并发导致假红的先例，
  在 CI 里跑它需要先解决隔离问题（不在本轮范围内）。
- 长会话内存、首 token 两项本轮未重测（探针未改动，仅 search 路径受影响）。
