# ADR-031：启动页「<5 字 / 未识别意图 → 二选一芯片」（V1.5 Flow 1）

- 状态：已采纳（2026-12-17）
- 关联：`docs/product/01-user-flows.md` Flow 1、`docs/product/00-product-design.md` §3.2 + V1.5 延后表（启动页「<5 字 / 未识别意图 → 二选一 chip」行）、`docs/product/05-visual-spec.md` §8
- 范围：P3 第五项（P3 收口）

## 背景

设计（`00-product-design.md` §3.2「输入不完整的处理（修复审计 M4）」+ `01-user-flows.md` Flow 1）：

- 用户输入少于 5 个字且回车 → **不直接猜测**，输入框下方出现两个选择芯片
  「新建一个项目」/「打开文件夹改这个」——用户点芯片选择路径；
- ≥ 5 个字且可识别为「从零构建」→ Flow 4（新建项目）；
- ≥ 5 个字但无法识别意图 → 仍出二选一芯片。

现状：启动页输入框回车无条件走 `onNewProject(value)`（哪怕输入是「做个游戏」或空串），
「从零开始」/「打开已有项目」两个常驻按钮承担全部选择——V1.5 延后表第 1 行标注「未实现」。

## 决策

### 1. 输入分类是确定性纯函数（零模型调用）

新增 `src/renderer/startIntent.ts`：

- `countStartChars(text)`：「字」= 去掉空白与常见标点后的 Unicode 码点数（emoji 算 1 字）——
  避免用 `String.length` 把代理对当 2 字。
- `startInputIntent(text): 'new-project' | 'ambiguous'`，判定顺序：
  1. 空/`countStartChars < 5` → `ambiguous`；
  2. 命中从零构建动作词 → `new-project`：
     - 中文：做 / 写 / 建 / 创建 / 新建 / 开发 / 设计 / 生成 / 制作 / 搭建 / 实现 / 画 / 整理 / 分类 / 合并 / 转换 / 清洗 / 拆分 / 优化 / 修复 / 排查 / 分析；
     - 英文整词：build / create / make / write / design / develop / generate / fix / refactor / organize / sort / analyze / convert / merge / clean（`\b` 边界——`remake` 不误命中 `make`）；
  3. 命中「打开已有东西」线索（打开 / 文件夹 / 目录 / 已有 / 现有 / 这个项目 / 我的项目 / repository / repo）→ `ambiguous`（芯片里有「打开文件夹改这个」）；
  4. 命中第一人称委托/意愿（帮我 / 我要 / 我想 / 给我 / 麻烦）→ `new-project`（如场景卡例句「X 系统今天出异常了，帮我看看」）；
  5. 其余 → `ambiguous`（「仍出二选一芯片」）。

分类是启发式而非语义理解：**启动页不调模型**（无网络/无 Key 依赖、零延迟、可单测）；
判错的成本被芯片兜底——`ambiguous` 只是多给一次选择，不会丢输入。

### 2. 启动页交互

`StartPage` 回车路径改为按 `startInputIntent(value)` 分流：

- `new-project` → 直接 `onNewProject(value)`（Flow 4，与既有行为一致）；
- `ambiguous` → 输入框下方显示 `.nf-start__chips`（`role="group" aria-label="选择开始方式"`）：
  - 「新建一个项目」（主 chip，IconPlus）→ `onNewProject(value)`（Flow 4）；
  - 「打开文件夹改这个」（IconFolder）→ `onOpenProject(value)`（文件选择器 → Flow 3，带入首句）。
- 编辑输入 / 点场景卡（预填）→ 芯片收起；再回车重新判定。
- 常驻按钮「从零开始」「打开已有项目」**不变**（按钮是显式选择，不经芯片门——对齐 Flow 1
  「点击『从零开始』→ Flow 4」）；芯片是回车路径的消歧，不替代常驻按钮。

## 后果

- 短输入/空输入回车不再静默新建项目或进入工作区——用户先选「新建」还是「打开文件夹」；
- 清晰请求（≥5 字命中动作词）回车行为与之前一致（既有 L3 测试全部保持绿地）；
- 无新 IPC、无模型调用、无持久化；样式新增 `.nf-start__chips` / `.nf-start__chip`（复用既有设计变量）。

## 验证

- L1 `startIntent.test.ts`（9 例）：字数口径（空白/标点不计、emoji=1 字）、<5 字边界、
  恰好 5 字边界、中文动作词、第一人称委托、英文整词边界（`remake` 不命中）、
  无法识别 ≥5 字、打开线索优先于委托词。
- L3 `startChips.interaction.ts`（4 例）：
  1. 「做个游戏」+ Enter → 芯片可见、未进工作区 → 点「新建一个项目」→ 工作区 + 原句自动发送；
  2. 「改一下」+ Enter → 芯片 → 点「打开文件夹改这个」→ 工作区（带入首句）；
  3. 「帮我做个记账工具」+ Enter → 直接进工作区（无需芯片）；
  4. 「今天天气怎么样」+ Enter → 仍出芯片；编辑输入 → 收起；再回车 → 再出。
- 负对照（均已恢复）：
  - A：回车门恒走 `onNewProject`（绕过分类）→ L3 用例 1 在「芯片可见」转红；
  - B：删 `OPEN_HINTS` 分支 → L1「打开线索优先」用例红（`帮我打开我的项目文件夹` 变 `new-project`）；
  - C：无法识别兜底改 `new-project` → L1 2 例红 + L3 用例 4 红（芯片不出现）。
