# ADR-028：Flow 4 S9/S11/S12——一键安装并预览（非技术出口）

- 状态：已采纳（2026-12-16）
- 关联：`docs/product/00-product-design.md` §3.7、`01-user-flows.md` Flow 4；`docs/decisions/013`（会话快照）、ADR-012（测完再修）
- 范围：V1.5 延后项「新项目 S9/S11/S12（新建项目页 / 安装进度 / 安装失败：安装报错、端口占用、权限不足）」

## 背景与现状（file:line 实证）

- **S9 新建项目页**：设计与 V1 实现的流程已**收敛**——「从零开始」→ 对话澄清 → 合并方案卡
  （ADR-024 单卡）→ 执行。独立的「输入 + 开始」页在 V1 从未存在，也不该再补：多一页只是把
  同一段对话流程拆两次。因此 S9 的处置是「**并入既有流程，不再单独立页**」（见后果）。
- **S11/S12 安装/预览**：主进程地基**完整存在**，渲染层零入口：
  - `serviceManager.startServer(rootPath, cmd)`：端口显式分配（避开宿主保留）、15s 等地址、
    失败检测（无输出=命令不存在/环境未就绪 → 明确错误）、宿主端口保护。
  - `envManager`：`node_modules` 是否存在、`node_modules/.bin` 工具链检测。
  - CSP `frame-src 'none'`：应用内 iframe 预览**被安全策略阻断**——预览面板不能引入外源。
- 设计原文的「第四步完成态 [一键安装并预览]」没有落点：交付包（`DeliveryPackage`）是
  「解决后」的产物，安装/预览是「交付之后的下一步」。

## 决策

### 1. 入口位置：交付包完成态（S11）

`DeliveryPanel` 在 `pkg.status === 'delivered'`（有产物）时显示「**一键安装并预览**」按钮，
内部是 `nf-preview` 区块（新组件 `PreviewPanel.tsx`），状态机：

```
idle → installing(正在安装依赖…) → starting(正在启动…) → running(已运行 · 打开预览)
                 └→ failed(安装失败/端口占用/权限不足——三分支) → 可重试/跳过
```

- **安装**：`npm install`（或项目 `packageManager` 探测：package-lock→npm / pnpm-lock→pnpm /
  yarn.lock→yarn）经 `tools.execute('bash', { command: installCmd, dir: rootPath })`——
  与模型工具同一执行通道（授权/超时/输出全复用），**不新开一条无授权路径**。
  `node_modules` 已存在 → 跳过安装直接启动（如实显示「依赖已就绪」）。
- **启动**：`tools.execute('start-server', { dir: rootPath, command })`——复用既有服务管理器
  （端口分配/隔离/清理全在 main）。
- **预览**：CSP 阻断 iframe → **用系统浏览器打开已运行的地址**（`shell.openExternal`，已有通道），
  按钮「在浏览器中打开」。应用内预览面板（iframe）**不做**——如果将来要，须先改 CSP 并单独 ADR
  评估（外源内容进渲染进程的风险面）。

### 2. 失败三分支（S12）

`PreviewPanel` 把失败分类为三种（纯映射函数 `classifyInstallFailure(output, error)` 可 L1 测）：

| 类别                | 判据（错误文本/退出码）                       | 文案与动作                                                                                   |
| ------------------- | --------------------------------------------- | -------------------------------------------------------------------------------------------- |
| `install-error`     | 其他（npm 报错/依赖解析失败）                 | 展示错误尾部（最多 12 行）+ [重试] [查看详情] [跳过（仅编辑代码）]                           |
| `port-occupied`     | `EADDRINUSE` / `address already in use`       | 「端口 N 被占用」+ [换个端口并重试]（`start-server` 再分配端口——main 的 allocatePort）[取消] |
| `permission-denied` | `EACCES` / `Permission denied` / `permission` | 「没有写入权限——请检查文件夹权限」+ [重试] [跳过]                                            |

- 「查看详情」展开完整输出（各 5000 字符上限，防 UI 卡死）。
- 「跳过」→ 状态 `skipped`，不重试；交付包其他能力不受影响。

### 3. 不做的（如实标注）

- **S9 不单独立页**：并入「从零开始 → 对话」既有流程（产品文档 V1.5 表处置为「已并入」）。
- **应用内 iframe 预览**不做（CSP `frame-src 'none'`；改动需单独安全评估）。
- 安装进度**不是精确百分比**：npm 无结构化进度接口——按阶段文案（安装中/启动中）。
- 不做「自动运行 dev」之外的自定义命令 UI（模型仍可用 start-server 工具跑）。

## 后果

- 非技术出口：「交付包完成 → 一键安装并预览 → 浏览器打开」的闭环首次可达。
- 安装/启动全走主进程既有能力（授权、端口、清理语义不分叉）；预览不引入外源进渲染进程。
- 已知取舍：浏览器而非应用内预览（CSP 安全优先）；端口占用分支的「换个端口」依赖
  `start-server` 的重新分配（同一个 rootPath 上 main 已 releasePort → 会分配新端口）。
- 未做（属 V2 或后续）：应用内预览（需 CSP 评估）、安装进度百分比、依赖更新提示。

## 验证

- L1 `installFailure.test.ts`：三分支判据（EADDRINUSE/EACCES/其他）、错误尾部截断、空输出防御。
- L1 `packageManager.test.ts`（如做探测）：lock 文件 → 命令映射。
- L3 `installPreview.interaction.ts`：
  - delivered 包 → 按钮出现；node_modules 已存在 → 跳过安装直接 start-server（断言 execute 调用参数）；
  - 启动成功 → running 态 + 「在浏览器中打开」→ `shell.openExternal` 入参 URL；
  - 安装失败（execute 返回 EACCES）→ 权限分支文案 + [跳过]；
  - 端口占用（EADDRINUSE）→ 「换个端口」+ 再次 start-server；
  - 重试路径：failed → [重试] → 再次安装并成功。
- 负对照：撤失败分类（全归 install-error）→ 端口/权限用例红；撤「node_modules 已存在跳过」→ 断言红。
- 真机冒烟（Linux）：真实项目（无 node_modules）→ 一键安装 → 启动 → 浏览器打开。
