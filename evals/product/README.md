# 产品级任务成功探针

固定剧本驱动**真实产品流程**，测量产品编排成功率（目标确认 → 方案确认 → 授权 → 工具执行 → 完成对账 → 已解决卡），并核验真实产物。

- `task-suite.cjs`：28 个任务与产物检查（纯数据，不依赖 Electron）——6 个正向任务（`write-single` 为 ADR-023 快速路径剧本：轻任务零确认卡 + 自动收口 + 执行条；另有 `quick-undo` 一键撤销、`dangerous-bash-card` 快速任务里的危险 bash 仍弹授权卡、`heavy-single-card` 重任务合并单卡回归（ADR-024））、1 个顺序违规恢复任务（`direct-write-after-goal`）、4 个拒绝路径任务（`reject-goal` / `reject-plan` / `reject-approval` / `reject-resolution`）、2 个信任模式任务（`strict-first-write` / `delegated-edit`）、1 个「允许并记住」任务（`remember-edit`：首次 edit 点记住 → 同文件第二次修改来源 auto 不弹卡）、1 个 bash 产出对账任务（`bash-produced-file`：bash 创建计划内文件 → 存在性核对认定已产出 → 已解决卡）与 12 个 mock-only 固定剧本任务（新增 `quick-undo` 一键撤销、`dangerous-bash-card` 危险 bash 仍弹卡、`heavy-single-card` 非 quick 声明不自动确认（单卡）、`long-mock-no-round-cap` 42 轮无上限为原有）（`evidence-gap` 证据不足回填、`tool-failure-recovery` 工具失败后改写入恢复、`reject-approval` 授权卡拒绝、`reject-resolution` 已解决卡「还要改」返工、`root-out-write` 根外写入约束、`network-retry` 网关网络瞬态断开 ×2 → 第 3 次尝试恢复、`network-exhausted` 断开 ×3 击穿重试预算 → 错误气泡 → 点「重试」恢复、`network-midstream` 流中途断开 → stream-reset 清半截内容 → 重试完成、`network-auto-retry` 写入完成后断开 ×3 → 产品自动续跑一次恢复）。`mockOnly` 的路径依赖固定剧本或连接断开注入，真实模型无法强制复现；真实模式运行其余 15 个任务（含新增 `plan-first-override` 覆盖任务；`heavy-single-card` 为剧本级回归，真实模型对单文件小任务会正确走快速路径）。
- `task-success.cjs`：Electron 探针，隔离 userData/HOME；默认本地 mock SSE；`NF_TASK_SUCCESS_REAL=1` 时改为真实 OpenAI 兼容端点（本机 Magpie）。按剧本发协议工具与真实工具调用，脚本点击确认/授权卡，结束后核验文件并审计隔离 userData 时间线（`approvalSource`、`completion.evidence_missing`、委托越界）。`mockOnly` 任务（失败注入类）在真实模式下跳过。
- `run-task-success.cjs`：每任务独立进程运行器，报告写 `.scratch/evals/product/`。

```bash
# 仓库根（需先构建 apps/desktop）
node evals/product/run-task-success.cjs
node evals/product/run-task-success.cjs --tasks write-single,script-bash
node evals/product/run-task-success.cjs --repeat 3 --timeout-ms 120000
# 信任模式覆盖（strict/standard/delegated；任务自带 trustMode 时以任务为准）
node evals/product/run-task-success.cjs --tasks strict-first-write --trust-mode strict
node evals/product/run-task-success.cjs --tasks delegated-edit --trust-mode delegated
# standard 负控（2026-11-24 审计关闭的编码缺口）：任务自带 delegated，覆盖为 standard 必须失败
# 且失败检查名含 "delegate"——防基础设施错误冒充负控通过
node evals/product/run-task-success.cjs --tasks delegated-edit --trust-override standard \
  --expect-fail --expect-fail-check delegate --repeat 3
# 真实模型 pilot（凭据只从环境变量读取，不写值；默认 http://127.0.0.1:3425/v1）
node evals/product/run-task-success.cjs --mode real --tasks approve-files-write --timeout-ms 600000
```

- 退出码：`0` 全部通过；`1` 有任务失败；`2` 参数/环境错误。
- 负控模式：`--expect-fail` 反转通过判定（全部运行必须以「期望失败」收口）；`--expect-fail-check <子串>` 进一步要求失败检查名包含该子串——失败行标记 `EXPECTED-FAIL`，意外通过标记 `UNEXPECTED-PASS`，失败但检查不匹配标记 `FAIL-CHECK-MISMATCH`。`--trust-override` 在任务自带 `trustMode` 之上强制覆盖信任档（负控专用）。
- 跳过语义：`real` 模式跳过 `mockOnly` 固定剧本任务（9 个）；`delegated` 信任模式跳过标记 `needsApprovalCard` 的任务（`remember-edit`——计划内 edit 自动放行、卡不会出现，按 ADR-015 委托语义该任务不适用，不是产品缺陷）。全部所选任务被跳过时运行器报错退出。
- **非人类**：mock 剧本固定，点击由脚本完成；`real` 模式虽由真实模型生成工具调用，但仍是固定剧本驱动与小样本 pilot，不代表模型能力或真人任务成功率。
- 授权卡出现时脚本点「允许执行」；剧本内清单写由产品默认 `standard` 信任模式自动放行。拒绝路径任务（`reject-*`）按任务标记点第一次出现的拒绝按钮（目标「重新描述」/ 方案「修改方案」/ 授权卡「拒绝」/ 已解决卡「还要改」），之后由脚本代表用户发送恢复文本（「继续」或返工要求），验证拒绝后产品能回到正向流程并完成。`reject-resolution` 的产品行为是只预填输入框、不发消息，因此探针在空闲后发送 `还要改：…` 文本，驱动返工动作与第二次完成声明。
- 原始数据与任务产物只在 `.scratch/`（gitignored）；凭据类环境变量在子进程启动前剔除；`real` 模式仅把 `MAGPIE_GATEWAY_KEY` 值注入子进程的 `NEONFORGE_API_KEY`。
- `network-*` 的失败注入：mock SSE 服务器对 chat 请求主动断开连接（undici `fetch` 抛 `TypeError: fetch failed`），网关对网络错误最多重试 2 次（共 3 击）。`network-retry` 断开前 2 个请求后第 3 次正常走剧本，检查注入 ≥2 与网关重试日志 ≥2；`network-exhausted` 断开前 3 个请求 → 错误气泡（时间线 `conversation.error` errorType=service）→ 探针点「重试」（重放上一回合，不追加用户消息）→ 恢复完成，检查注入 ≥3 / 重试日志 ≥2 / 重试点击 ≥1；`network-midstream` 首个请求先写一条 content delta 再断开 → 网关 `stream-reset`（半截输出必须从消息里清除）→ 重试完成，检查断开 ≥1 / `[ipc] SEND stream-reset` ≥1 / 重试 ≥1 / 无半截残留。`network-auto-retry` 放行前 3 个 chat 请求（目标/方案/写入轮）后在对话中途断开 ×3 → 网关重试耗尽 → renderer `finishError` 的「目标/方案已确认后瞬态失败自动续跑一次」路径恢复完成，检查注入 ≥3 / 重试 ≥2 / 人工点击 = 0。均防止「未触发却通过」。
