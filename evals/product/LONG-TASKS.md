# 长程任务集（真实模型多步任务）

`task-suite-long.cjs` —— 与 `task-suite.cjs` 平行的一套任务，目标是**测产品能否承载长程任务**，不是给模型打分。

## 与主任务集的区别

|           | `task-suite.cjs`                                       | `task-suite-long.cjs`                         |
| --------- | ------------------------------------------------------ | --------------------------------------------- |
| 步骤      | 单文件写入，1 轮完成（记录里 write-single 全程 ~2.7s） | 多文件、多步骤，轮次由模型决定                |
| mock 剧本 | 有 `rounds` 固定剧本                                   | 无剧本（真实模型自主决策）                    |
| 运行模式  | mock + real 都跑                                       | **仅 real**（mock 模式自动 SKIP）             |
| 超时      | 180s 默认                                              | 10 分钟下限，可用任务 `timeoutMs` 覆盖        |
| 预置输入  | 无                                                     | `seed` 字段（项目目录创建后、模型动手前写入） |

## 设计约束

1. **验收全部读文件 / 可复跑命令**——不评判模型说了什么。每个任务的 `checks` 都能被独立执行。
2. **不依赖网络与 npm install**——沙箱无外网，任务里明确要求零依赖。
3. **prompt 只给目标与硬约束，不给步骤**——测的是产品编排能力，不是提示工程。

## 现有任务

| id                           | 考察点                                                               |
| ---------------------------- | -------------------------------------------------------------------- |
| `long-csv-report`            | 读输入 → 写脚本 → 跑 → 产出结构化汇总；缺失值处理与排序              |
| `long-refactor-module`       | 拆分单文件为多模块且对外行为不变（回归意识）                         |
| `long-fix-bug-suite`         | 读失败测试 → 定位缺陷 → 改源码 → 全绿；不得改测试                    |
| `long-second-task-isolation` | 交付后点「新问题」再交付；压确认位归零与旧产物留存（唯一多回合任务） |

`long-second-task-isolation` 用 `secondTask` 字段描述第二回合，harness 会在第一回合收口后点「新问题」再驱动一遍。它同时锁住两条**产品语义**（实测确认，非缺陷）：

1. 「新问题」不切回启动页，而是在工作区对话区显示启动卡片（`.nf-chat__input` 可用，不在 `.nf-start__input`）。
2. 「新问题」只换会话不换项目目录——`handleUserMessage` 的条件是 `!rootPath && onProjectCreated`，`rootPath` 仍在。同项目多个问题共享产物目录是有意设计（检查改为「恰好 1 个项目目录」，而不是凭空假设的「两个独立目录」）。

## 至今抓到的问题（这套任务是为此存在的）

第一、二次真跑各暴露一个真产品缺陷，均已修复并有测试锁定：

| 症状                               | 根因                                                                                                                                 | 修复                                                                       |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------- |
| 601s 无任何反馈，对话停死          | 模型返回 `done` 但无 content 也无 toolCalls；引擎遇 `calls.length===0` 直接 `releaseWorking`，UI 又因 `status='done'` 不渲染重试按钮 | 空响应置 `status='error'` + `maybeContinue` 自动重试一次（按用户回合配额） |
| 目标未确认却弹方案卡，任务随后卡死 | write 被 gate 拦 → 翻译成 `userRequested='plan'` → `deriveDecisionPoint` 规则 5 兜底没查 `goalConfirmed`                             | 兜底在 `goalConfirmed` 前一律返回 `'none'`                                 |

衡量指标里值得看的：`stages.nudges`（探针被迫推「先确认目标」的次数——修复后从 1 降到 0）、`lastUi.toolCallsSeen`（模型实际做了多少轮）、`actualMs`。

## 运行

```bash
# 仓库根，真实模型（需 MAGPIE_GATEWAY_KEY；网关默认 127.0.0.1:3425）
MAGPIE_GATEWAY_KEY=... node evals/product/run-task-success.cjs --mode real --tasks long-csv-report

# 三个一起
MAGPIE_GATEWAY_KEY=... node evals/product/run-task-success.cjs --mode real \
  --tasks long-csv-report,long-refactor-module,long-fix-bug-suite
```

## 判定器自检

新增任务时，先证明判定器能区分对错——造一份正确的解、一份错的解，各自跑 `checks`。
「永远为真」的检查等于没有检查（本仓库曾因此撤掉过一条测试）。

## 坑：判定器里执行用户脚本必须带 `ELECTRON_RUN_AS_NODE=1`

`checks` 跑在 Electron 主进程里，`process.execPath` 指向 **Electron 二进制**，不是 node。
直接拿它执行用户的 `report.js`：

- 脚本照样执行、stdout 照样打印（Electron 内嵌 Node）；
- 但进程以「Electron 应用」身份启动，**在无 DISPLAY 的环境里初始化图形栈失败并挂住/崩溃**；
- `execFileSync` 的 20s timeout 到点被杀 → 输出完整正确，判定器却报「执行失败/超时」。

实测：`timeout 8 electron report.js` → 打印完输出后 `Missing X server or $DISPLAY`、被 signal 杀死；
`ELECTRON_RUN_AS_NODE=1 electron report.js` → 72ms 正常退出。

所以本文件统一用 `runNodeSync` / `runNodeEvalSync`（内部注入该环境变量）。新增检查不要绕过它们。
