# ADR-034：入库前脱敏闸——暂存新增行的凭据扫描（V2）

- 状态：accepted
- 日期：2026-12-17
- 关联：AGENTS.md 规则 1；ADR-020 后续（V2 候选 2）

## 背景

AGENTS.md 规则 1 要求「凭据只引用环境变量或本机凭据文件路径，不写值」，但此前只靠人工自查，没有任何机械门禁。ADR-020 处置陈旧分支时登记了 `archive/legacy-design-line-2026-10` 分支里的 `desens-scan.py` 作为 V2 候选（仅登记思路，不引用其裁定过程）。本 ADR 在 main 的语境下重新论证并落地。

## 决策

1. **工具**：新增 `tools/desens-scan.py`（标准库、单文件）。默认扫描 `git diff --cached -U0 --diff-filter=ACMR` 的**新增行**，命中即 exit 1；`git diff` 本身失败 exit 2（fail-closed，不静默放行）；无命中 exit 0。输出只给 `文件:行号` 与「已掩码，N 字符」，不回显命中的任何字符。`--selftest` 验证正例、负例与 diff 解析。
2. **只查凭据类**：范围限定为「凭据值」（已知前缀令牌、`Bearer` 长令牌、`api_key/secret/password/... = "值"` 引号字面量）与「私钥块」（`-----BEGIN ... PRIVATE KEY-----`）。**不**移植归档脚本的内网地址 / 主机名与账号 / 本机用户目录 / 本地盘路径 / 个人号码五类——本仓现有测试夹具与基线文档中这些字面量大量存在（全仓原型扫描实测：内网地址 30 处、本机用户目录 12 处、本地盘路径 15 处、主机名与账号 8 处），纳入会淹没真信号；且 AGENTS 规则 1 只约束凭据。
3. **误报压白名单 `BENIGN`**：环境变量引用（`process.env.X` / `os.environ` / `getenv` / `${VAR}` / `$VAR`）、占位符（`<...>`、`your-key-here`、`placeholder`、示例/占位）、`undefined/null`、测试专用词（`dummy`/`fake`/`example`/`sample`、`should-not-leak`、`not-a-real`）；引号值以 `/`、`~`、盘符开头视为路径而非凭据。白名单来自对全仓的实测误报：测试夹具里的 `should-not-leak` 形态、`secret = '/tmp/...'` 路径变量、`sk-invalid-key-for-test` 测试 key、评测脚本的 `dummy` key。
4. **接入**：
   - `lefthook.yml` 的 `pre-commit` 增加 `desens-scan` 命令（`python3 tools/desens-scan.py`），与既有 lint-staged 并行；失败阻断提交。
   - `.github/workflows/qa.yml` 触发路径加 `tools/**`，quality job 增加 `python3 tools/desens-scan.py --selftest` 步骤（钩子装在本机 `.git/hooks`，CI 不触发钩子，至少保证扫描器逻辑不坏）。
   - 豁免文件：`tools/desens-scan.py` 自身（规则含正例样本）与 `apps/desktop/package-lock.json`。
   - `AGENTS.md` 规则 1/2 与 `CONTRIBUTING.md` 补机械门禁说明。

## 威胁模型与已知边界（诚实说明）

- 只拦**暂存新增行**里的**字面量凭据**；不扫已有历史、不扫删除行、不防已入库凭据的事后清理（需轮换）。
- 可被 `git commit --no-verify` 绕过；CI 目前只跑 `--selftest`，不扫 PR diff，因此它降低事故概率而不是密码学保证。
- 不覆盖非凭据类敏感信息（内网拓扑、个人号码、本机用户名路径等）——见决策 2。
- 凭据若被编码或拼接拆分则扫不到；白名单词出现在真凭据值中也会漏检（概率低，可接受）。
- 误报处理：优先改成环境变量引用或占位符；确属测试夹具则在 `BENIGN` 补一条**具体**白名单并在本 ADR 追加记录，不得关闭扫描。

## 验证

- `python3 tools/desens-scan.py --selftest`：正例 9 全中、负例 14 全不误报、diff 解析（删除行不触发 / 行号 / 豁免文件跳过）通过。
- 临时仓库实测：干净暂存 → 0；暂存新增凭据行 → 1 且输出掩码；仅旧凭据行未动 → 0；豁免文件 → 0；非 git 目录 → 2（fail-closed）。
- 全仓现存文件扫描 0 命中（验证白名单覆盖现有夹具后不产生噪声）。
- 负对照（均先红后恢复）：① 停用凭据模式 → `--selftest` 漏检红 + 临时仓库暂存凭据 rc 变 0；② 移除 `BENIGN` 的测试词白名单 → 误报红；③ 移除豁免文件判断 → diff 解析断言红。
- CI quality job `脱敏闸自测` 步骤通过；lefthook 命令配置与 Prettier 检查通过。

## 后果

- 积极：AGENTS 规则 1 从人工纪律变成提交期硬门禁；误报面经过全仓实测收敛，不制造大量噪声。
- 代价：pre-commit 依赖本机有 `python3`（Linux/macOS 均自带，CI ubuntu-latest 自带）；每次提交多一次毫秒级 `git diff` + 正则扫描。
- 后续若要防 `--no-verify` 绕过，可在 CI 增加对 PR diff 的扫描选项（本轮不做）。
