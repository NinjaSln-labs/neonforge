# ADR-027：Flow 8 应用生命周期（上次项目恢复 / 崩溃恢复 / 退出确认）

- 状态：已采纳（2026-12-16）
- 关联：`docs/product/00-product-design.md`「V1.5 明确延后」Flow 8 行；`01-user-flows.md` Flow 8；ADR-013（会话快照恢复）、ADR-018（main 权威）、ADR-026（写后确认——退出确认的计数来源）
- 范围：V1.5 延后项「应用生命周期 Flow 8（上次项目恢复、退出暂存确认、崩溃恢复）」

## 背景

Flow 8 设计原文三件事：

1. 启动检测「上次意外关闭的项目」→ 自动恢复 + 搭档提示进度；
2. 应用关闭前有未决改动 → 「有 N 处改动已暂存但未写入，关闭后保留」[关闭] [取消]；
3. 崩溃 → 下次启动自动恢复。

实现现状：**消息 + 任务快照恢复已做**（ADR-013，按项目根分键 `nf-session:<root>`），队列 running
恢复为 blocked 已做（`recoverInterruptedTasks`），变更集已持久化（`changesets.json` + WAL）——
缺的只是「**项目级**」：应用不知道上次打开了哪个项目，也没有「上次是否崩溃」的信号。

数据来源核对（file:line 实证）：

- `main.ts` 的退出只做子进程清理（`before-quit` / `window-all-closed` / `SIGTERM`），无退出确认；
- `workspace.ts` 的 `currentRoot` 只在 `openFolder` 时赋值、不落盘；
- 渲染层 `App.tsx` 每次启动一律 `hasKey()` → 启动页，从不读「上次项目」。

## 决策

### 1. 上次项目与崩溃标记（主进程权威）

新增 `LifecycleStore`（`main/lifecycleStore.ts`，纯类可单测；实例 `userData/workspace/lifecycle.json`，
原子写）：

```json
{ "running": true, "lastRoot": "/path/to/project" }
```

- `beginRun()`：读旧状态 → `crashed = running`（上次进程没写回 false = 走了崩溃/SIGKILL 路径）→
  写回 `running: true`，并把 `crashed` 缓存在内存（本次进程内稳定，**不随后续写入变化**——
  StrictMode 双调 / 页面刷新不会把「崩溃过」读成「没崩溃」）。
- `markCleanExit()`：正常退出时写 `running: false`。
- `setLastRoot(root)`：随项目切换更新；返回/启动页时写 `null`（由渲染层上报——这是用户动作事实）。
- 损坏 JSON → 按首次运行处理（不阻断启动）。

### 2. 启动自动恢复

`App.tsx` 引导顺序不变（先 `hasKey`）：有 Key 且 `lifecycle.status()` 返回
`crashed === true && lastRoot !== null`（且主进程已校验目录仍在）→ **直接进工作区**，其余情况 → 启动页。

- 目录已被删除/移动 → `status` 返回 `lastRoot: null`，回落启动页（自动恢复不得造假/无意义跳转）。
- 恢复后在工作区顶部显示一次性提示条「已恢复到上次意外关闭之前的位置」（`nf-recovery`，可关闭）。
- 对话/任务/确认位由既有 ADR-013 快照按 `lastRoot` 键恢复——本 ADR 不重复造轮子。

### 3. 退出确认（仅未决改动时拦截）

**计数口径（如实，不冒充）**：`changeset:list` 数据的权威源——各会话变更集中
`status === 'pending'` 的项数（生产上是 strict 档写后待确认，ADR-026）。
设计原文写「已暂存未写入」，但 V1.5 的写前暂存仍未实现（Flow 6 延后），文件实际已写入，
因此文案只说真话：「有 N 处改动待你确认（已写入，关闭后保留审核记录）」。**已暂存计数通道继续预留。**

**拦截路径**（两条都要，缺一条就会漏）：

- 窗口关闭（点 × / Cmd+W）：`win.on('close')` → 有未决且未确认 → `preventDefault()` → 通知渲染层；
- 应用退出（Cmd+Q / `app.quit()`）：`before-quit` → 同样拦截。

渲染层收到推送 `lifecycle:quit-requested {pending}` 后显示应用内确认层
（`QuitConfirm.tsx`：`role="dialog"`、aria-modal、[关闭] [取消]）：
[关闭] → `lifecycle.quitConfirm(true)` → 主进程放行并 `app.quit()`；
[取消] → `lifecycle.quitConfirm(false)` → 主进程保持运行。无窗口可发时放行（确认只是提醒，
数据都已持久化，不因确认层缺失而卡死退出）。

**测试环境豁免**：`NF_TEST_USERDATA`（真机探针/性能探针）下**不拦截**——探针收尾走 `app.quit()`，
弹出无人应答的确认层会让整条探针链挂死（2026-12-15 的 strict 档取证已证明 pending 项真实存在于
探针尾部）。这是测试基建事实，不是产品语义。

### 4. 正常退出 = 标记 clean

`before-quit` 真实放行时（含 SIGTERM 兜底路径）调用 `markCleanExit()`——下次启动 `crashed=false`，
正常关闭不自动恢复（符合 Flow 8「仅意外关闭自动恢复」）。

## 后果

- 崩溃恢复链路：`dirty` 标记 → 启动自动进工作区 → 快照恢复消息/任务/确认位 → 队列 running→blocked（既有）。
- 退出确认只在有未决改动时出现；无改动时关闭体验不变（不打扰）。
- 已知取舍：正常退出后再次打开应用回到启动页（不自动恢复）——与设计一致；用户可从启动页「打开已有项目」。
  如需「上次项目列表/最近项目」属 V2 候选，不在本 ADR 范围。
- 未做：退出时自动保存对话草稿（消息本就每轮持久化，无需额外）；「暂存未写入」确认（等真正的写前暂存）；
  多窗口场景（产品是单窗口应用，实现按单窗口）。

## 验证

- L1 `lifecycleStore.test.ts`：崩溃检测（running=true → crashed）、正常退出后不判崩溃、lastRoot 保留/清空、
  损坏文件回退首次运行。
- L1 `changeSetService.test.ts`：跨会话 pending 计数（含 0 与非 0；applied 不计）。
- L3 `flow8Lifecycle.interaction.ts`：崩溃标记 → 自动进工作区 + 恢复条 + 可关闭；无崩溃 → 启动页无恢复条；
  退出确认层文案与按钮（关闭/取消 → `quitConfirm` 入参）；启动页往返时 `setLastRoot` 上报 null。
- 负对照（红→绿各证一次）：撤 `crashed` 判断 → 自动恢复用例红；撤退出确认渲染 → 确认层用例红；
  撤 `setLastRoot` 上报 → null 上报用例红；撤 `pendingCount` 的 pending 过滤 → L1 计数红。
- **真机冒烟（Linux，`.scratch` 临时 harness）**：seed `{running:true, lastRoot:<proj>}` → 启动真实 dist：
  屏幕 == 工作区、恢复条文案命中、逐秒 7 次采样 `running/lastRoot` 稳定不变、强杀后仍 `running=true`——2/2 通过。
  未闭环项（测试基建限制，非产品缺陷，如实记录）：
  ① `xvfb-run` 包装层吞 SIGTERM，外部信号到不了 Electron 主进程——「SIGTERM 正常退出写 running=false」
  这条真机路径未能验证（`markCleanExit` 的写盘语义由 L1 覆盖）；② Electron 单实例 socket 路径受 TMPDIR
  长度限制（scratch 深路径会 FATAL `Socket path too long`），harness 必须用短 `/tmp` 目录。
  后续若要做端到端崩溃恢复自动化，应把 harness 跑在 macOS（`mac-gui` 无 xvfb 包装层）或用 `NF_SMOKE_NO_QUIT`
  - 外部 `app.quit()` 触发文件而非进程信号。
