# ADR-026：Flow 6 真实 diff 供给与写后确认（V1.5）

- 状态：已采纳（2026-12-15）
- 关联：`docs/product/00-product-design.md` §3.5 / §五状态栏；`01-user-flows.md` Flow 6；`02-components.md` §12/§16；ADR-019（`changeset.reviewed` 接线）、ADR-025（队列审核暂停）
- 用户裁定（2026-12-15，同轮两次确认）：**先选 B「谨慎档写前两段式 + 标准档写后审」，再因「写前暂存会让模型回合内读到旧内容、打断真实长任务」改选 S1「写后确认」**。此前否决的是「全部模式写前暂存」（A）与「完全不动写入路径、仅展示 diff」（C）。

## 背景

D10（2026-11-30）裁定 V1 的写入语义是**一体式**：授权 → 写盘 → 变更项直接 `applied`。
`pending`/`reviewItem` 保留为 V1.5 Flow 6 的接入点，但生产上没有 `pending` 生产者，
交付包的 `diffs` 只来自 demo 桥（`DeliveryPackage.diffs` 恒空），状态栏「待审核」也因此恒 0。

Flow 6 的设计原文是「先出待审核 diff → 接受=暂存（不写盘）→ 最后统一写入」。直接照搬会与
模型回合内的真实行为冲突：真实长任务里模型写完文件**紧接着**跑验证/再编辑同一文件，
写前暂存会让它读到旧内容——2026-12-03 与 2026-12-14 的真机长任务证明这条链路是一等公民。

## 决策

### 1. 真实 diff 供给（主进程）

- `ChangeSetService.recordMutation()` 在记录每个变更项时**派生真实 unified diff**：
  基线内容（`changeset-baselines/<session>/<item>.base` 或调用方 preWrite）↔ 写后内容。
  新增 `src/main/unifiedDiff.ts`（纯函数）：`buildHunks/buildUnifiedDiff` 生成标准 unified diff
  （公共前后缀剥离 + 3 行上下文 + 整行截断保护），`applyUnifiedDiffText` 为忠实 hunk 应用器。
- 变更项新增字段 `diff: string | null`（无变化/旧数据为缺省）。
- **为什么不复用 `applyDiff.parseUnifiedDiff/applyDiffToFile`**：2026-12-15 往返实测发现它把连续 `+`
  行各自推进行号，`3 del + 3 add` 这类替换块应用后顺序错乱（期望 `new-a/new-b/new-c`，实际
  `new-a/new-c/old-c`）。既有函数只覆盖「1:1 替换 + 单点插入」；真实 diff 必须往返无损，
  交付层改用 `applyUnifiedDiffText`。既有函数与既有测试保持原语义（其它调用方不受影响）。
- renderer 交付层：`MainWorkspace` 新增 `refreshDeliveryDiffs`——从 `changeset:list` 取
  `status==='applied'` 且有 diff 的项，注入 `deliveryPkg.diffs`（**真实供给**，demo 注入时仍优先）。
  这些项都已在磁盘，diff 卡只提供「回滚」——**绝不渲染「接受并写入」**（防止重复应用），
  通过 `appliedPaths` prop 把「已应用集合」传给 `DeliveryPanel`（新增 `useState` 初值 + effect 同步）。

### 2. 写后确认（strict 档）——`pending` 的首个生产者

- **判定源在写入发生地**（`tools.ts recordChange`）：`getTrustPolicyStore().load() === 'strict'`
  时 `recordMutation(..., postWriteReview=true)`。
- 写入照常落盘（授权卡已批准）；变更项状态 `pending` + `postWrite: true`、带真实 diff，
  集合状态 `proposed`；**不发 `changeset.applied`**（等确认后由 `changeset.reviewed` 表达）。
- 交付包「变更集」区：`待确认（已写入）` 标签 + 真实 diff 渲染 +
  「确认保留」（→ `review(approved)` → `applied`）/「拒绝并回滚」（原因必填 → `review(rejected)`
  → **先按基线校验回滚该文件**，再记 `rejected`）。
- 标准档 / delegated 一体式语义不变（D10 不动）：变更项仍直接 `applied`。
- 同一文件的后续写入：已 `applied` 的条目保持 `applied`（不被洗回 pending，一键回滚仍可用）；
  仍 `pending`（写后待确认）的条目保持 `pending`，diff 更新为「首次基线 ↔ 最新内容」。

### 3. 回滚安全

- `review(rejected)` 的回滚与 `tools:revert`/`revert()` 同语义：当前内容必须先通过 `afterHash`
  校验（用户已手工改过 → `conflicted`，拒绝覆盖，审核记录 `revertError`）；新建文件
  （`baseHash=null`）→ 删除（**lstat 先判 symlink**，不跟随链接删根外目标——2026-11-17 教训）。
- `expectedAfterHash`/`recordRevert`/整集 `revert` 均放行 `pending+postWrite` 项（文件已落盘）。

### 4. 状态栏计数

- `待审核 N 处` 的数据源不变（`changeset` 中 `pending` 项数）——**写后确认让这个计数第一次真实出现**。
- `已暂存` 通道继续预留：写后确认不是「暂存」（文件已写），不冒充。

## 后果

- 状态栏「待审核」从「Flow 6 生产者上线后自然出现」变为真实链路（strict 档写入即进计数）。
- 交付包开发者视图不再依赖 demo 数据；`changeset.reviewed` 事件在生产路径可达。
- 已知取舍：strict 档下模型写完即验证，变更项在用户确认前是 pending——若用户不确认，
  文件已写盘（这是「写后确认」的定义）；拒绝会回滚。一键回滚与回滚整个变更集仍可用。
- 未做（仍属 V1.5 余项）：真正的「暂存不写 + 审核后统一写入」（需要回合在审核点停住 +
  写入后继续机制）；逐处键盘导航（↑↓/←→/Delete/Space）；批注「只改此处」回路；拖拽排序。

## 验证

- L1：`unifiedDiff.test.ts`（7 例：往返无损/新建/删除/整文件重写/截断整行）；
  `changeSetService.test.ts` 新增 5 例（写后确认确认/拒绝回滚/冲突/新建删除/重复写入）。
- L3：`postWriteReview.interaction.ts`（写后确认的真实 diff 与按钮、确认入参、拒绝原因必填、无 diff 防御）。
- 负对照：见 coverage-matrix 行（撤 postWrite 分支 → 确认用例红；撤拒绝回滚 → 文件未恢复断言红）。
