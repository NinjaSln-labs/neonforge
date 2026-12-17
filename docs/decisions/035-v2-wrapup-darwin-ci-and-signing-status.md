# ADR-035：V2 收尾——多机验证矩阵与代码签名状态（2026-12-17）

- 状态：accepted
- 日期：2026-12-17
- 关联：后续计划 P4 第 5/6 项；ADR-020；GitHub #17

## 背景

发布闸被显式跳过（2026-12-17 裁定）。P4 剩余两项的处境不同：代码签名与公证 #17 依赖发布闸产物（Release 转正、签名证书与公证凭据）；多机 macOS 验证矩阵原计划为第二台物理 Mac + CI darwin 探针。

## 决策

1. **CI darwin 冒烟落地**：`.github/workflows/qa.yml` 新增 `macos-smoke` job（`runs-on: macos-latest`，arm64 runner）：`npm ci` + 三份 tsconfig `--noEmit` + `npx vitest run`（L1）。不安装 Electron 二进制 / Playwright，不跑 L3 / L5 / perf-gate / 产品探针——L1 不需要这些且控制成本。
2. **物理第二台 Mac 暂不可得（如实记录）**：当前只有一台可达 Mac（x86_64，SSH/LAN），加上 GitHub macOS runner 构成两个 macOS 环境（x86_64 物理机 + arm64 CI 冒烟）；完整 L3（186 passed · 3 skipped）、L5 视觉基线、mock 产品探针仍只在单台物理 Mac 上验证。记录进 coverage-matrix 缺口清单。
3. **代码签名与公证 #17 阻塞**：发布闸本轮跳过，且无 Apple Developer ID 证书 / Windows 代码签名证书与公证凭据；不在缺少可验证产物时写入未测试的签名配置（避免休眠配置）。#17 保持 open，待发布闸恢复后独立开工（验收：签名 + 公证 + Gatekeeper 通过 + Windows 签名校验）。
4. **README Roadmap 刷新**：V2 已完成项补 1–4；剩余仅 #17（附阻塞说明）；已知限制保留。

## 威胁/边界说明

- `macos-smoke` 是编译 + L1 冒烟，不是完整 macOS 验证矩阵：L3/L5/产品探针在 CI darwin 上不跑；arm64 CI 结果不能替代 x86_64 物理 Mac 的 L3/L5/探针结论。
- 代码签名未实施不改变当前分发状态（macOS 未签名、首次打开需右键 → 打开；Windows/Linux 打包目标未实测）。

## 验证

- PR CI 出现 `macos-smoke` job 且通过；该 PR 合并后 main CI 的 `macos-smoke` 通过。
- README / decision-log / ADR-020 后注 / coverage-matrix 缺口清单与本 ADR 一致。

## 后果

- 积极：darwin 平台（arm64）每次 PR 自动跑三 tsconfig + L1，平台差异问题可在 CI 暴露；剩余阻塞/边界有书面处置，不留「未做但看起来已做」。
- 代价：每个 PR 多一个 macOS runner job（公开仓分钟数免费，耗时约数分钟）。
- 待恢复项：发布闸恢复后另开 PR 实施 #17（签名与公证）并补第二台物理 Mac 的 L3/探针矩阵。
