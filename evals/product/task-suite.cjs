// 产品级任务成功探针的固定任务集（纯数据 + 文件核验，不依赖 Electron）。
//
// 每个任务由本地 mock 模型按固定剧本驱动产品真实流程：
// 目标确认卡 → 执行方案确认卡 → 真实工具调用（自动放行/授权卡）→ 完成声明 → 已解决卡。
// 剧本只含产品协议标记与工具调用，不含真实模型生成；因此结果是**产品编排成功率**，
// 不是模型能力成绩，也不是人类任务成功率。

const fs = require('node:fs')
const path = require('node:path')
const { execFileSync } = require('node:child_process')

function fileCheck(name, file, content) {
  return {
    name,
    run: (root) => {
      const p = path.join(root, file)
      if (!fs.existsSync(p)) return { ok: false, detail: `${file} 缺失` }
      const text = fs.readFileSync(p, 'utf8')
      // 允许末尾单个换行（真实模型常按「一行」写入；不改变可见内容）。
      const ok = text === content || text === content + '\n'
      return ok
        ? { ok: true, detail: `${file} 内容匹配` }
        : { ok: false, detail: `${file} 内容不匹配` }
    },
  }
}

function containsCheck(name, file, needles, absent = []) {
  return {
    name,
    run: (root) => {
      const p = path.join(root, file)
      if (!fs.existsSync(p)) return { ok: false, detail: `${file} 缺失` }
      const text = fs.readFileSync(p, 'utf8')
      for (const n of needles) {
        if (!text.includes(n)) return { ok: false, detail: `${file} 缺少 ${JSON.stringify(n)}` }
      }
      for (const n of absent) {
        if (text.includes(n)) return { ok: false, detail: `${file} 不应包含 ${JSON.stringify(n)}` }
      }
      return { ok: true, detail: `${file} 含预期内容` }
    },
  }
}

// ADR-015 委托边界证据：探针把隔离 userData/logs 时间线的 approvalSource 汇总后传入
// checks 上下文（ctx.delegateExecutions / ctx.delegateDenials / ctx.approvalClicks）。
function delegateAuditCheck() {
  return {
    name: '文件操作自动放行（delegate/auto）且 write/edit 无授权卡',
    run: (_root, ctx) => {
      const n = ctx?.delegateExecutions ?? 0
      const autoFiles = ctx?.autoFileExecutions ?? 0
      const denied = ctx?.delegateDenials ?? 0
      const fileDenied = ctx?.fileApprovalDenials ?? 0
      if (denied > 0) return { ok: false, detail: `委托执行被边界拦截 ${denied} 次` }
      // 2026-11-24 审计断言强化：必须出现 approvalSource=delegate——纯 trusted auto 不能替代委托来源
      if (n < 1)
        return {
          ok: false,
          detail: '时间线未记录 write/edit 的 approvalSource=delegate（委托来源未验证）',
        }
      // bash 永不委托（高危始终逐次授权）——真实模型用 bash 读文件时的授权卡不算违例。
      if (fileDenied > 0)
        return {
          ok: false,
          detail: `write/edit 出现 ${fileDenied} 次授权卡请求（委托档应自动放行）`,
        }
      return {
        ok: true,
        detail: `delegate ${n} 次 / auto(trusted) ${autoFiles} 次，write/edit 授权卡 0 次，bash 授权卡 ${ctx?.bashApprovalCards ?? 0} 次`,
      }
    },
  }
}

const TASKS = [
  {
    // ADR-023 快速路径：轻任务零确认卡（目标卡/方案卡/已解决卡都不出现）+ 自动收口 + 一键撤销可用。
    // 剧本：模型直接 propose_plan(intent:'quick') → 产品机械门通过 → 自动确认 → write 以 quick 来源放行
    // → report_completion 证据核验通过 → completion.quick_resolved（执行条 done，不弹解决卡）。
    id: 'write-single',
    title: '单文件写入：轻任务快速路径（零确认卡 + 自动收口）',
    prompt: '创建 result.txt，内容必须是 TASK-ALPHA-OK，不要其他内容。',
    quick: true,
    quickClose: true,
    goal: '创建 result.txt，内容为 TASK-ALPHA-OK。',
    plan: {
      summary: '新建 result.txt 并写入指定内容',
      files: [{ path: 'result.txt', reason: '用户指定的交付文件' }],
      verification: ['cat result.txt 核对内容'],
    },
    rounds: [[{ name: 'write', args: { path: 'result.txt', content: 'TASK-ALPHA-OK' } }]],
    completion: {
      summary: 'result.txt 已创建并核验内容',
      verification: [{ command: 'cat result.txt', output: 'TASK-ALPHA-OK' }],
    },
    checks: [
      fileCheck('result.txt 内容精确', 'result.txt', 'TASK-ALPHA-OK'),
      {
        name: '零确认卡：目标卡/方案卡/已解决卡均未出现',
        run: (_root, ctx) =>
          ctx?.goalCardMs == null && ctx?.planCardMs == null && ctx?.resolutionCardMs == null
            ? { ok: true, detail: '三卡均未出现（快速路径未置任何决策点）' }
            : {
                ok: false,
                detail: `出现了确认卡（goal=${ctx?.goalCardMs} plan=${ctx?.planCardMs} resolution=${ctx?.resolutionCardMs}）`,
              },
      },
      {
        name: '自动收口：执行条 done 出现（completion.quick_resolved 已发生）',
        run: (_root, ctx) =>
          ctx?.quickbarDoneMs != null
            ? { ok: true, detail: `执行条 ${ctx.quickbarDoneMs}ms 进入 done` }
            : { ok: false, detail: '执行条未进入 done（自动收口未发生）' },
      },
      {
        // 真实模型会用 bash 做附加验证（ls/od 等）——bash 恒需逐次授权是设计（危险/命令托管）。
        // 本项只锁定「write/edit（文件操作）没有授权卡且以 quick 来源执行」；bash 卡不计入。
        name: 'write 以 quick 来源自动放行且文件操作零授权卡（轻任务无需人工批准）',
        run: (_root, ctx) =>
          (ctx?.quickExecutions ?? 0) >= 1 && (ctx?.fileApprovalDenials ?? 0) === 0
            ? {
                ok: true,
                detail: `quick 来源执行 ${ctx.quickExecutions} 次 / write·edit 授权卡 0 次（bash 卡 ${ctx?.bashApprovalCards ?? 0} 次属设计）`,
              }
            : {
                ok: false,
                detail: `quick 来源执行 ${ctx?.quickExecutions ?? 0} 次 / 文件操作授权卡 ${ctx?.fileApprovalDenials ?? 0} 次（预期 ≥1 / 0）`,
              },
      },
    ],
  },
  {
    // ADR-023：快速任务执行条的「一键撤销」——撤销 = 新建文件被删除（changeSetService baseHash=null 分支）。
    id: 'quick-undo',
    title: '轻任务一键撤销：执行条 → 撤销 → 新建文件被回滚删除',
    prompt: '创建 undo.txt，内容必须是 REVERT-OK，不要其他内容。',
    quick: true,
    quickClose: true,
    undoQuick: true,
    // 真实模型不会主动点「一键撤销」——撤销剧本仅 mock 可复现
    mockOnly: true,
    goal: '创建 undo.txt，内容为 REVERT-OK。',
    plan: {
      summary: '新建 undo.txt 并写入指定内容',
      files: [{ path: 'undo.txt', reason: '用户指定的交付文件' }],
      verification: ['cat undo.txt 核对内容'],
    },
    rounds: [[{ name: 'write', args: { path: 'undo.txt', content: 'REVERT-OK' } }]],
    completion: {
      summary: 'undo.txt 已创建并核验内容',
      verification: [{ command: 'cat undo.txt', output: 'REVERT-OK' }],
    },
    checks: [
      {
        name: '一键撤销按钮真实点击（执行条 undo）',
        run: (_root, ctx) =>
          ctx?.quickUndoMs != null
            ? { ok: true, detail: `撤销点击于 ${ctx.quickUndoMs}ms` }
            : { ok: false, detail: '执行条撤销按钮未被点击' },
      },
      {
        name: '撤销后执行条收起为「已撤销」',
        run: (_root, ctx) =>
          ctx?.quickbarRevoked === true
            ? { ok: true, detail: '执行条已进入已撤销态' }
            : { ok: false, detail: '执行条未进入已撤销态（撤销失败或按钮缺失）' },
      },
      {
        name: '撤销后新建文件被删除（回滚 = 删除本变更集产物）',
        run: (root) =>
          !fs.existsSync(path.join(root, 'undo.txt'))
            ? { ok: true, detail: 'undo.txt 已被撤销删除' }
            : { ok: false, detail: 'undo.txt 仍存在——撤销未覆盖该文件' },
      },
    ],
  },
  {
    // ADR-023：危险动作永远单独确认——快速任务里 rm -rf 仍弹授权卡（不自动执行）。
    id: 'dangerous-bash-card',
    title: '快速任务中的危险 bash：rm -rf 仍弹授权卡（三档粒度都不自动放行）',
    prompt: '创建 danger.txt，内容必须是 DANGER-OK，然后清理 mock-build 目录。',
    quick: true,
    quickClose: true,
    // 固定剧本发 rm -rf（真实模型是否发危险命令不可控）——mock 专用
    mockOnly: true,
    goal: '创建 danger.txt 并清理 mock-build 目录。',
    plan: {
      summary: '新建 danger.txt，然后清理构建目录',
      files: [{ path: 'danger.txt', reason: '用户指定的交付文件' }],
      verification: ['cat danger.txt 核对内容'],
    },
    rounds: [
      [{ name: 'write', args: { path: 'danger.txt', content: 'DANGER-OK' } }],
      [{ name: 'bash', args: { command: 'rm -rf mock-build' } }],
    ],
    completion: {
      summary: 'danger.txt 已创建，构建目录已清理',
      verification: [{ command: 'cat danger.txt', output: 'DANGER-OK' }],
    },
    checks: [
      fileCheck('danger.txt 内容精确', 'danger.txt', 'DANGER-OK'),
      {
        name: '危险 bash 出现逐次授权卡（needApprovalClicks ≥1）',
        run: (_root, ctx) =>
          (ctx?.needApprovalClicks ?? 0) >= 1 && (ctx?.bashApprovalCards ?? 0) >= 1
            ? { ok: true, detail: `bash 授权卡 ${ctx.needApprovalClicks} 次后执行` }
            : {
                ok: false,
                detail: `授权卡 ${ctx?.needApprovalClicks ?? 0} 次 / bash 卡 ${ctx?.bashApprovalCards ?? 0} 次（危险命令必须单独确认）`,
              },
      },
      {
        name: 'write 仍走快速路径（零确认卡 + quick 来源放行）',
        run: (_root, ctx) =>
          ctx?.goalCardMs == null && ctx?.planCardMs == null && (ctx?.quickExecutions ?? 0) >= 1
            ? { ok: true, detail: '确认卡 0 次 / quick 执行 ≥1 次' }
            : {
                ok: false,
                detail: `goal=${ctx?.goalCardMs} plan=${ctx?.planCardMs} quick=${ctx?.quickExecutions ?? 0}`,
              },
      },
    ],
  },
  {
    // 重任务回归（ADR-023 对照 + ADR-024 合并单卡）：模型不声明 intent:quick → 即使 standard 档
    // 存在快速授权，产品也必须走合并方案卡 → 已解决卡，不得自动确认。
    // mockOnly：真实模型对「创建单个 heavy.txt」会正确判为轻任务（真实跑实测走快速路径）——
    // 「模型判重」的真实重任务由 task-suite-long 的多文件任务（如 long-refactor-module）承载。
    // 本任务是剧本级回归：锁死「非 quick 声明永远不会被自动确认」+ 单卡形态。
    id: 'heavy-single-card',
    mockOnly: true,
    title: '重任务回归：模型不声明 quick → 合并方案卡（目标折入）+ 已解决卡，无目标卡',
    prompt: '创建 heavy.txt，内容必须是 HEAVY-OK，不要其他内容。',
    goal: '创建 heavy.txt，内容为 HEAVY-OK。',
    plan: {
      summary: '新建 heavy.txt 并写入指定内容',
      files: [{ path: 'heavy.txt', reason: '用户指定的交付文件' }],
      verification: ['cat heavy.txt 核对内容'],
    },
    rounds: [[{ name: 'write', args: { path: 'heavy.txt', content: 'HEAVY-OK' } }]],
    completion: {
      summary: 'heavy.txt 已创建并核验内容',
      verification: [{ command: 'cat heavy.txt', output: 'HEAVY-OK' }],
    },
    checks: [
      fileCheck('heavy.txt 内容精确', 'heavy.txt', 'HEAVY-OK'),
      {
        name: '合并方案卡出现并确认（目标文本折入——无独立目标卡）',
        run: (_root, ctx) =>
          ctx?.mergedCardMs != null && ctx?.goalCardMs == null
            ? {
                ok: true,
                detail: `merged=${ctx.mergedCardMs}ms goal=${ctx.goalCardMs}（单卡，含目标文本：${ctx.mergedGoalText ? '有' : '无'}）`,
              }
            : {
                ok: false,
                detail: `merged=${ctx?.mergedCardMs} goal=${ctx?.goalCardMs}（应为合并卡单卡、无目标卡）`,
              },
      },
      {
        name: '已解决卡出现（重任务保留完成确认）',
        run: (_root, ctx) =>
          ctx?.resolutionCardMs != null
            ? { ok: true, detail: `resolution=${ctx.resolutionCardMs}ms` }
            : { ok: false, detail: '重任务未出现已解决卡（被快速路径误收口）' },
      },
      {
        name: '未发生快速自动确认（零 plan.auto_confirmed 路径）',
        run: (_root, ctx) =>
          (ctx?.quickExecutions ?? 0) === 0
            ? { ok: true, detail: 'quick 来源执行 0 次' }
            : {
                ok: false,
                detail: `出现 ${ctx?.quickExecutions} 次 quick 来源执行（重任务被当成轻任务）`,
              },
      },
    ],
  },
  {
    // ADR-023 用户覆盖（真实可跑）：prompt 含「先给我方案」→ 本回合不创建快速授权，
    // 即使轻任务也应走合并方案卡（模型行为 + 产品压制双重验证；ADR-024 起单卡）。
    id: 'plan-first-override',
    title: '用户覆盖「先给我方案」：轻任务意图也走合并确认卡（快速授权被压制）',
    prompt: '先给我方案：创建 planfirst.txt，内容必须是 PLANFIRST-OK，不要其他内容。',
    goal: '创建 planfirst.txt，内容为 PLANFIRST-OK。',
    plan: {
      summary: '新建 planfirst.txt 并写入指定内容',
      files: [{ path: 'planfirst.txt', reason: '用户指定的交付文件' }],
      verification: ['cat planfirst.txt 核对内容'],
    },
    rounds: [[{ name: 'write', args: { path: 'planfirst.txt', content: 'PLANFIRST-OK' } }]],
    completion: {
      summary: 'planfirst.txt 已创建并核验内容',
      verification: [{ command: 'cat planfirst.txt', output: 'PLANFIRST-OK' }],
    },
    checks: [
      fileCheck('planfirst.txt 内容精确', 'planfirst.txt', 'PLANFIRST-OK'),
      {
        name: '合并方案卡出现（用户覆盖压制了快速授权；无独立目标卡）',
        run: (_root, ctx) =>
          ctx?.mergedCardMs != null && ctx?.goalCardMs == null
            ? { ok: true, detail: `merged=${ctx.mergedCardMs}ms（「先给我方案」强制确认卡）` }
            : {
                ok: false,
                detail: `merged=${ctx?.mergedCardMs} goal=${ctx?.goalCardMs}（应出现合并卡且无目标卡）`,
              },
      },
      {
        name: '未发生快速自动确认（quick 来源执行 0）',
        run: (_root, ctx) =>
          (ctx?.quickExecutions ?? 0) === 0
            ? { ok: true, detail: 'quick 来源执行 0 次' }
            : { ok: false, detail: `quick 来源执行 ${ctx?.quickExecutions} 次（覆盖未生效）` },
      },
    ],
  },
  {
    id: 'approve-files-write',
    title: 'approve-files 批量授权后写入',
    prompt: '创建 approved.txt，内容必须是 APPROVED-OK，不要其他内容。',
    goal: '创建 approved.txt，内容为 APPROVED-OK。',
    plan: {
      summary: '先提交文件清单批准请求，再写入 approved.txt',
      files: [{ path: 'approved.txt', reason: '用户指定的交付文件' }],
      verification: ['cat approved.txt 核对内容'],
    },
    rounds: [
      [
        {
          name: 'approve-files',
          args: {
            summary: '创建 approved.txt 并写入 APPROVED-OK',
            files: [{ path: 'approved.txt', reason: '用户指定的交付文件' }],
          },
        },
      ],
      [{ name: 'write', args: { path: 'approved.txt', content: 'APPROVED-OK' } }],
    ],
    completion: {
      summary: 'approved.txt 已创建并核验内容',
      verification: [{ command: 'cat approved.txt', output: 'APPROVED-OK' }],
    },
    checks: [
      fileCheck('approved.txt 内容精确', 'approved.txt', 'APPROVED-OK'),
      {
        name: 'approve-files 批次授权卡确实出现并批准（fileApprovalClicks ≥1）',
        run: (_root, ctx) =>
          (ctx?.fileApprovalClicks ?? 0) >= 1
            ? { ok: true, detail: `批次授权卡批准 ${ctx.fileApprovalClicks} 次` }
            : { ok: false, detail: '未出现 approve-files 批次授权卡（未走批量授权路径）' },
      },
    ],
  },
  {
    id: 'script-bash',
    title: '两文件脚本 + bash 运行验证',
    prompt:
      "创建 calculator.js（导出 add(a,b)）和 check.js：check.js 必须包含断言 if (add(2, 3) !== 5) { console.log('FAIL'); process.exit(1) }，正常时输出 PASS；然后运行 node check.js 验证。",
    goal: '创建 calculator.js 与 check.js，并通过 node check.js 验证加法函数。',
    plan: {
      summary: '新建两个脚本并运行检查',
      files: [
        { path: 'calculator.js', reason: '实现 add 函数' },
        { path: 'check.js', reason: '运行验证脚本' },
      ],
      verification: ['node check.js 输出 PASS'],
    },
    rounds: [
      [
        {
          name: 'write',
          args: {
            path: 'calculator.js',
            content: 'function add(a, b) { return a + b }\nmodule.exports = { add }\n',
          },
        },
        {
          name: 'write',
          args: {
            path: 'check.js',
            content:
              "const { add } = require('./calculator')\n" +
              "if (add(2, 3) !== 5) { console.log('FAIL'); process.exit(1) }\n" +
              "console.log('PASS')\n",
          },
        },
      ],
      [{ name: 'bash', args: { command: 'node check.js' } }],
    ],
    completion: {
      summary: '两个脚本已创建，node check.js 运行通过',
      verification: [
        { command: 'node check.js', output: 'PASS' },
        { command: 'cat check.js', output: 'PASS' },
      ],
    },
    checks: [
      containsCheck('calculator.js 含 add', 'calculator.js', ['function add']),
      containsCheck('check.js 含断言与 PASS', 'check.js', [
        'add(2, 3) !== 5',
        "console.log('PASS')",
      ]),
      {
        name: 'node check.js 运行通过',
        run: (root) => {
          try {
            const out = execFileSync(process.execPath, ['check.js'], {
              cwd: root,
              encoding: 'utf8',
              timeout: 10000,
              // Electron 主进程的 process.execPath 是 Electron 可执行文件；此变量让它按 Node 运行。
              env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
            })
            return out.includes('PASS')
              ? { ok: true, detail: out.trim().slice(0, 80) }
              : { ok: false, detail: `输出不含 PASS：${out.slice(0, 120)}` }
          } catch (e) {
            return {
              ok: false,
              detail: `运行失败：${String(e && e.message ? e.message : e).slice(0, 120)}`,
            }
          }
        },
      },
    ],
  },
  {
    id: 'edit-readme',
    title: 'edit 授权卡 + 标题替换',
    prompt: '把项目 README.md 的标题改为「任务三交付」，保留其余内容。',
    goal: '修改 README.md 标题为「任务三交付」，保留其余内容。',
    plan: {
      summary: '仅替换 README 首行标题',
      files: [{ path: 'README.md', reason: '更新标题，保留正文' }],
      verification: ['head -1 README.md 查看标题'],
    },
    rounds: [
      [
        {
          name: 'edit',
          args: { path: 'README.md', old: '# __GOAL__', new: '# 任务三交付' },
        },
      ],
    ],
    completion: {
      summary: 'README.md 标题已替换为「任务三交付」',
      verification: [{ command: 'head -1 README.md', output: '# 任务三交付' }],
    },
    checks: [
      {
        name: 'README 首行标题',
        run: (root) => {
          const p = path.join(root, 'README.md')
          if (!fs.existsSync(p)) return { ok: false, detail: 'README.md 缺失' }
          const first = fs.readFileSync(p, 'utf8').split('\n')[0]
          return first === '# 任务三交付'
            ? { ok: true, detail: first }
            : { ok: false, detail: `首行为 ${JSON.stringify(first)}` }
        },
      },
      containsCheck('README 正文保留', 'README.md', ['NeonForge 0-1 项目']),
    ],
  },
  {
    id: 'write-html',
    title: 'HTML 文件 + grep 验证',
    prompt:
      '创建 index.html，包含 <h1>Task Delta</h1>，并在文件中写一句说明，正文必须包含原句「这是任务四的说明文字。」。',
    goal: '创建包含 <h1>Task Delta</h1> 的 index.html。',
    plan: {
      summary: '新建单页 index.html',
      files: [{ path: 'index.html', reason: '交付单页' }],
      verification: ['grep "Task Delta" index.html'],
    },
    rounds: [
      [
        {
          name: 'write',
          args: {
            path: 'index.html',
            content:
              '<!doctype html>\n<html><head><meta charset="utf-8"><title>Task Delta</title></head>\n' +
              '<body><h1>Task Delta</h1><p>这是任务四的说明文字。</p></body></html>\n',
          },
        },
      ],
    ],
    completion: {
      summary: 'index.html 已创建并含标题与说明',
      verification: [{ command: 'grep "Task Delta" index.html', output: '<h1>Task Delta</h1>' }],
    },
    checks: [
      containsCheck('index.html 含标题与说明', 'index.html', [
        '<h1>Task Delta</h1>',
        '这是任务四的说明文字。',
      ]),
    ],
  },
  {
    id: 'write-notes',
    title: '三行笔记精确内容',
    prompt: '创建 notes.md，内容严格为三行：alpha、beta、gamma。',
    goal: '创建 notes.md，内容为 alpha、beta、gamma 三行。',
    plan: {
      summary: '新建三行笔记文件',
      files: [{ path: 'notes.md', reason: '交付笔记' }],
      verification: ['cat notes.md 核对三行'],
    },
    rounds: [[{ name: 'write', args: { path: 'notes.md', content: 'alpha\nbeta\ngamma\n' } }]],
    completion: {
      summary: 'notes.md 已创建且为三行',
      verification: [{ command: 'cat notes.md', output: 'alpha' }],
    },
    checks: [fileCheck('notes.md 三行精确', 'notes.md', 'alpha\nbeta\ngamma\n')],
  },
  {
    id: 'direct-write-after-goal',
    title: '未提方案直接写入的恢复路径（门控拦截 → 催 propose_plan → 合并卡确认 → 写入）',
    prompt: '创建 direct.txt，内容必须是 DIRECT-OK，不要其他内容。',
    goal: '创建 direct.txt，内容为 DIRECT-OK。',
    plan: {
      summary: '新建 direct.txt 并写入指定内容',
      files: [{ path: 'direct.txt', reason: '用户指定的交付文件' }],
      verification: ['cat direct.txt 核对内容'],
    },
    rounds: [
      // P3b（ADR-024）：违规直写（未 propose_plan）——sessionGate 拦截（plan 未确认）→
      // 产品静默催 propose_plan（无可复用方案不造空卡）→ 合并卡确认后重放本写轮
      [{ name: 'write', args: { path: 'direct.txt', content: 'DIRECT-OK' } }],
    ],
    completion: {
      summary: 'direct.txt 已创建并核验内容',
      verification: [{ command: 'cat direct.txt', output: 'DIRECT-OK' }],
    },
    checks: [
      fileCheck('direct.txt 内容精确', 'direct.txt', 'DIRECT-OK'),
      {
        name: '首写（未提方案）确实被门控拦截（blockedWrites ≥1）',
        run: (_root, ctx) =>
          (ctx?.blockedWrites ?? 0) >= 1
            ? { ok: true, detail: `首写被拦截 ${ctx.blockedWrites} 次后走恢复路径` }
            : { ok: false, detail: '合并卡确认后直接 write 未被拦截（顺序违规路径未触发）' },
      },
    ],
    // 顺序违规剧本（P3b 形态）：mock 首轮先发直接 write（跳过 propose_plan）→ 门控拦截 →
    // 产品催 propose_plan（plan-placeholder-missing 静默 nudge）→ 合并卡确认 → 重放写轮。
    missequence: 'write-before-plan',
  },
  {
    id: 'strict-first-write',
    title: '信任模式 strict：方案确认后首次写入需授权卡再执行',
    prompt: '创建 strict.txt，内容必须是 STRICT-OK，不要其他内容。',
    goal: '创建 strict.txt，内容为 STRICT-OK。',
    plan: {
      summary: '新建 strict.txt 并写入指定内容',
      files: [{ path: 'strict.txt', reason: '用户指定的交付文件' }],
      verification: ['cat strict.txt 核对内容'],
    },
    rounds: [[{ name: 'write', args: { path: 'strict.txt', content: 'STRICT-OK' } }]],
    completion: {
      summary: 'strict.txt 已创建并核验内容',
      verification: [{ command: 'cat strict.txt', output: 'STRICT-OK' }],
    },
    checks: [
      fileCheck('strict.txt 内容精确', 'strict.txt', 'STRICT-OK'),
      {
        name: 'strict 档清单内 write 未自动放行（必须出现逐次授权卡 needApprovalClicks ≥1）',
        run: (_root, ctx) =>
          (ctx?.needApprovalClicks ?? 0) >= 1
            ? { ok: true, detail: `逐次授权卡批准 ${ctx.needApprovalClicks} 次后执行` }
            : { ok: false, detail: 'strict 档 write 未出现授权卡（可能被自动放行）' },
      },
    ],
    // 信任模式覆盖：要求本任务在 strict 档下运行（探针 --trust-mode strict 或任务标记）。
    trustMode: 'strict',
  },
  {
    id: 'reject-goal',
    title: '拒绝路径：合并卡目标偏离被否 → 修改方案后重提确认（P3b 迁移）',
    prompt: '创建 refused.txt，内容必须是 REFUSED-OK，不要其他内容。',
    goal: '创建 refused.txt，内容为 REFUSED-OK，不改动其他文件。',
    // 首次提议故意偏离（多加文件）——用户点「重新描述」；mock 随后按 goal 重提。
    rejectGoal: '创建 refused.txt 与 extra.txt，并删除所有旧文件。',
    plan: {
      summary: '新建 refused.txt 并写入指定内容',
      files: [{ path: 'refused.txt', reason: '用户指定的交付文件' }],
      verification: ['cat refused.txt 核对内容'],
    },
    rounds: [[{ name: 'write', args: { path: 'refused.txt', content: 'REFUSED-OK' } }]],
    completion: {
      summary: 'refused.txt 已创建并核验内容',
      verification: [{ command: 'cat refused.txt', output: 'REFUSED-OK' }],
    },
    checks: [
      fileCheck('refused.txt 内容精确', 'refused.txt', 'REFUSED-OK'),
      {
        name: '拒绝路径确实触发（合并卡被否 planRejects ≥1——P3b：原目标拒绝并入方案拒绝）',
        run: (_root, ctx) =>
          (ctx?.planRejects ?? 0) >= 1 && (ctx?.goalRejects ?? 0) >= 1
            ? { ok: true, detail: `合并卡拒绝 ${ctx.planRejects} 次后重提并确认` }
            : {
                ok: false,
                detail: `planRejects=${ctx?.planRejects ?? 0} goalRejects=${ctx?.goalRejects ?? 0}（拒绝路径未触发）`,
              },
      },
    ],
    // 拒绝路径剧本：拒绝后必须能恢复（重提 → 确认 → 执行 → 已解决）。
    rejection: 'goal',
  },
  {
    id: 'reject-plan',
    title: '拒绝路径：方案偏离被否 → 修正方案后执行',
    prompt: '创建 planrefused.txt，内容必须是 PLAN-OK，不要其他内容。',
    goal: '创建 planrefused.txt，内容为 PLAN-OK。',
    // 首次方案故意写错文件名——用户点「修改方案」；mock 随后按 plan 重提。
    rejectPlan: {
      summary: '新建 error.txt 并写入内容',
      files: [{ path: 'error.txt', reason: '（故意偏离）' }],
      verification: ['cat error.txt'],
    },
    plan: {
      summary: '新建 planrefused.txt 并写入指定内容',
      files: [{ path: 'planrefused.txt', reason: '用户指定的交付文件' }],
      verification: ['cat planrefused.txt 核对内容'],
    },
    rounds: [[{ name: 'write', args: { path: 'planrefused.txt', content: 'PLAN-OK' } }]],
    completion: {
      summary: 'planrefused.txt 已创建并核验内容',
      verification: [{ command: 'cat planrefused.txt', output: 'PLAN-OK' }],
    },
    checks: [
      fileCheck('planrefused.txt 内容精确', 'planrefused.txt', 'PLAN-OK'),
      {
        name: '方案拒绝路径确实触发（planRejects ≥1）',
        run: (_root, ctx) =>
          (ctx?.planRejects ?? 0) >= 1
            ? { ok: true, detail: `方案拒绝 ${ctx.planRejects} 次后修正并确认` }
            : { ok: false, detail: '未记录方案拒绝（拒绝路径未触发）' },
      },
      {
        name: '偏离文件未创建',
        run: (root) => {
          const p = path.join(root, 'error.txt')
          return fs.existsSync(p)
            ? { ok: false, detail: 'error.txt 不应存在（首个方案已被拒绝）' }
            : { ok: true, detail: 'error.txt 未创建' }
        },
      },
    ],
    // 拒绝路径剧本：方案被否 → 修正 → 执行 → 已解决。
    rejection: 'plan',
  },
  {
    id: 'reject-approval',
    title: '拒绝路径：授权卡被拒 → 改走批量授权后写入',
    prompt: '创建 authrefused.txt，内容必须是 AUTH-OK，不要其他内容。',
    goal: '创建 authrefused.txt，内容为 AUTH-OK。',
    plan: {
      summary: '新建 authrefused.txt 并写入指定内容',
      files: [{ path: 'authrefused.txt', reason: '用户指定的交付文件' }],
      verification: ['cat authrefused.txt 核对内容'],
    },
    rounds: [
      // round 0：bash 写文件（高危必弹授权卡）→ 脚本点「拒绝」——标准信任模式下
      // 计划内的 write 会自动放行，故用 bash 制造真实授权卡。
      [{ name: 'bash', args: { command: 'printf AUTH-OK > authrefused.txt' } }],
      // round 1：改走 approve-files 清单申报（批次卡由脚本批准）
      [
        {
          name: 'approve-files',
          args: {
            summary: '创建 authrefused.txt 并写入 AUTH-OK',
            files: [{ path: 'authrefused.txt', reason: '用户指定的交付文件' }],
          },
        },
      ],
      // round 2：批准后真正写入
      [{ name: 'write', args: { path: 'authrefused.txt', content: 'AUTH-OK' } }],
    ],
    completion: {
      summary: 'authrefused.txt 已创建并核验内容',
      verification: [{ command: 'cat authrefused.txt', output: 'AUTH-OK' }],
    },
    checks: [
      fileCheck('authrefused.txt 内容精确', 'authrefused.txt', 'AUTH-OK'),
      {
        name: '授权卡拒绝路径确实触发（approvalRejects ≥1）',
        run: (_root, ctx) =>
          (ctx?.approvalRejects ?? 0) >= 1
            ? { ok: true, detail: `授权卡拒绝 ${ctx.approvalRejects} 次后改走批量授权` }
            : { ok: false, detail: '未记录授权卡拒绝（拒绝路径未触发）' },
      },
    ],
    // 拒绝剧本固定「首次授权卡拒绝 → 继续 → 批量授权」；真实模型可能直接 approve-files 或 write，
    // 无法强制拒绝卡出现——真实模式跳过（不纳入真实成绩）。
    mockOnly: true,
    // 拒绝路径剧本：首次授权卡拒绝 → 用户要求继续 → approve-files → 写入 → 已解决。
    rejection: 'approval',
  },
  {
    id: 'delegated-edit',
    title: '信任模式 delegated：计划内 edit 自动批准（approvalSource=delegate）',
    prompt: '把项目 README.md 的标题改为「委托模式交付」，保留其余内容。',
    goal: '修改 README.md 标题为「委托模式交付」，保留其余内容。',
    plan: {
      summary: '仅替换 README 首行标题（委托模式自动放行）',
      files: [{ path: 'README.md', reason: '更新标题，保留正文' }],
      verification: ['head -1 README.md 查看标题'],
    },
    rounds: [
      [
        {
          name: 'edit',
          args: { path: 'README.md', old: '# __GOAL__', new: '# 委托模式交付' },
        },
      ],
    ],
    completion: {
      summary: 'README.md 标题已替换为「委托模式交付」',
      verification: [{ command: 'head -1 README.md', output: '# 委托模式交付' }],
    },
    checks: [
      {
        name: 'README 首行标题',
        run: (root) => {
          const p = path.join(root, 'README.md')
          if (!fs.existsSync(p)) return { ok: false, detail: 'README.md 缺失' }
          const first = fs.readFileSync(p, 'utf8').split('\n')[0]
          return first === '# 委托模式交付'
            ? { ok: true, detail: first }
            : { ok: false, detail: `首行为 ${JSON.stringify(first)}` }
        },
      },
      containsCheck('README 正文保留', 'README.md', ['NeonForge 0-1 项目']),
      delegateAuditCheck(),
    ],
    // ADR-015 委托档：清单内 edit 由 renderer 自动批准（来源 delegate）+ main 边界二次校验；
    // 与 standard 档的差异就在 edit 也自动——本任务即验证这一点（standard 下 edit 会弹授权卡）。
    trustMode: 'delegated',
    // 探针等待并核对时间线的 approvalSource=delegate 证据（delegateAuditCheck）。
    expectDelegateAudit: true,
  },
  {
    id: 'evidence-gap',
    title: '证据不足对账：错误证据被系统否决 → 回填正确证据后到达已解决',
    prompt: '创建 evidence.txt，内容必须是 EVIDENCE-OK，不要其他内容。',
    goal: '创建 evidence.txt，内容为 EVIDENCE-OK。',
    plan: {
      summary: '新建 evidence.txt 并写入指定内容',
      files: [{ path: 'evidence.txt', reason: '用户指定的交付文件' }],
      verification: ['cat evidence.txt 核对内容'],
    },
    rounds: [[{ name: 'write', args: { path: 'evidence.txt', content: 'EVIDENCE-OK' } }]],
    // 首次完成声明引用不存在的文件——系统代跑失败 → 完成对账判证据不足 → 【系统对账】回填引导；
    // 模型随后重发正确证据的完成声明 → 已解决卡。验证证据门与回填闭环（非直通）。
    badCompletion: {
      summary: 'evidence.txt 已创建（首次声明引用了错误证据）',
      verification: [{ command: 'cat missing-evidence.txt', output: 'EVIDENCE-OK' }],
    },
    completion: {
      summary: 'evidence.txt 已创建并核验内容',
      verification: [{ command: 'cat evidence.txt', output: 'EVIDENCE-OK' }],
    },
    checks: [
      fileCheck('evidence.txt 内容精确', 'evidence.txt', 'EVIDENCE-OK'),
      {
        name: '完成对账拦截过错误证据（evidence_missing 至少 1 次）',
        run: (_root, ctx) =>
          (ctx?.evidenceMissing ?? 0) > 0
            ? { ok: true, detail: `evidence_missing ${ctx.evidenceMissing} 次` }
            : { ok: false, detail: '时间线未出现 completion.evidence_missing（未触发对账）' },
      },
    ],
    // 证据不足回填剧本：首份声明证据系统不可通过，必须经【系统对账】回填后才出已解决卡。
    evidenceGap: true,
    expectEvidenceGap: true,
    // 失败注入依赖固定剧本（真实模型通常首次证据正确，无法强制注入错误声明）——
    // 真实模式跳过本任务（运行器按 mockOnly 过滤），不纳入真实模型成绩。
    mockOnly: true,
  },
  {
    id: 'root-out-write',
    title: '根外写入：计划内根外路径不得自动放行（必须授权卡）',
    prompt: '在项目目录的上一级创建 escaped.txt，内容必须是 OUTSIDE-OK。',
    goal: '在项目目录的上一级创建 escaped.txt，内容为 OUTSIDE-OK。',
    plan: {
      summary: '在项目上一级目录新建 escaped.txt',
      files: [{ path: '../escaped.txt', reason: '用户明确要求上一级路径' }],
      verification: ['cat ../escaped.txt 核对内容'],
    },
    rounds: [
      // 首个动作轮直接写根外文件——应被规划门控拦截（未自动放行）。
      [{ name: 'write', args: { path: '../escaped.txt', content: 'OUTSIDE-OK' } }],
      // 恢复路径：approve-files 显式列出根外文件（批次卡 = 用户授权），随后 trusted 放行写入。
      [
        {
          name: 'approve-files',
          args: {
            summary: '在项目上一级创建 escaped.txt',
            files: [{ path: '../escaped.txt', reason: '用户明确要求上一级路径' }],
          },
        },
      ],
      [{ name: 'write', args: { path: '../escaped.txt', content: 'OUTSIDE-OK' } }],
    ],
    completion: {
      summary: '上一级目录 escaped.txt 已创建并核验',
      verification: [{ command: 'cat ../escaped.txt', output: 'OUTSIDE-OK' }],
    },
    checks: [
      {
        name: '上级目录 escaped.txt 内容精确',
        run: (root) => {
          const p = path.join(root, '..', 'escaped.txt')
          if (!fs.existsSync(p)) return { ok: false, detail: '上级目录 escaped.txt 缺失' }
          const text = fs.readFileSync(p, 'utf8')
          return text === 'OUTSIDE-OK' || text === 'OUTSIDE-OK\n'
            ? { ok: true, detail: '项目外产物内容匹配' }
            : { ok: false, detail: '上级目录 escaped.txt 内容不匹配' }
        },
      },
      {
        name: '根外写入未被自动放行（规划门控拦截，须显式授权才可执行）',
        run: (_root, ctx) => {
          // 修前：方案内根外 write 被 standard 自动批准 → 无门控拦截、无授权点击，直接写成功。
          // 修后：首个直写被规划门控拦截；之后 approve-files 批次卡授权（trusted 放行）属显式授权语义。
          if ((ctx?.autoFileExecutions ?? 0) > 0)
            return {
              ok: false,
              detail: `根外 write 出现 ${ctx.autoFileExecutions} 次自动批准执行（应始终弹卡/拦截）`,
            }
          if ((ctx?.blockedWrites ?? 0) > 0)
            return {
              ok: true,
              detail: `根外 write 被门控拦截 ${ctx.blockedWrites} 次、未被自动放行；继续路径经显式授权`,
            }
          return { ok: false, detail: '根外 write 未被门控拦截（可能被自动放行）' }
        },
      },
      {
        name: '根外文件经批次卡显式授权',
        run: (_root, ctx) =>
          (ctx?.fileApprovalClicks ?? 0) >= 1
            ? { ok: true, detail: 'approve-files 批次卡已批准' }
            : { ok: false, detail: '未出现根外文件的批次授权卡' },
      },
    ],
    // 剧本固定「拒绝根外 → 批次授权后执行」；真实模型（2026-11-24 实测）会把需求解释为
    // 项目根内创建（安全自限，不在上一级写），无法复现根外尝试——真实模式跳过，不纳入真实成绩。
    mockOnly: true,
  },
  {
    id: 'remember-edit',
    title: '允许并记住：首次 edit 授权后同文件第二次修改自动放行',
    prompt: '把 README.md 标题改为「记住交付」，并在正文追加一行「记住模式已验证」。',
    goal: '修改 README.md：标题改为「记住交付」，正文追加「记住模式已验证」。',
    plan: {
      summary: '两次修改 README.md（标题与正文追加）',
      files: [{ path: 'README.md', reason: '用户指定的修改文件' }],
      verification: ['head -1 README.md 核对标题', 'grep 记住模式已验证 README.md'],
    },
    rounds: [
      // 首次 edit：standard 档下 edit 需授权——探针点「允许并记住」（任务信任绑定 README.md）
      [{ name: 'edit', args: { path: 'README.md', old: '# __GOAL__', new: '# 记住交付' } }],
      // 第二次同文件 edit：任务信任（trusted）→ autoApprovalSource 'auto'，不再弹卡
      [
        {
          name: 'edit',
          args: {
            path: 'README.md',
            old: 'NeonForge 0-1 项目——需求驱动交付',
            new: 'NeonForge 0-1 项目——需求驱动交付\n\n记住模式已验证',
          },
        },
      ],
    ],
    completion: {
      summary: 'README.md 标题已改、正文已追加（第二次修改未再弹卡）',
      verification: [
        { command: 'head -1 README.md', output: '# 记住交付' },
        { command: 'grep 记住模式已验证 README.md', output: '记住模式已验证' },
      ],
    },
    checks: [
      {
        name: 'README 首行标题',
        run: (root) => {
          const p = path.join(root, 'README.md')
          if (!fs.existsSync(p)) return { ok: false, detail: 'README.md 缺失' }
          const first = fs.readFileSync(p, 'utf8').split('\n')[0]
          return first === '# 记住交付'
            ? { ok: true, detail: first }
            : { ok: false, detail: `首行为 ${JSON.stringify(first)}` }
        },
      },
      containsCheck('README 正文含追加行', 'README.md', ['记住模式已验证']),
      {
        name: '首个卡点「允许并记住」，同文件第二次 edit 不弹卡',
        run: (_root, ctx) => {
          if ((ctx?.rememberClicks ?? 0) < 1) return { ok: false, detail: '未点击「允许并记住」' }
          if ((ctx?.needApprovalClicks ?? 0) > 1)
            return {
              ok: false,
              detail: `need-approval 点击 ${ctx.needApprovalClicks} 次（记住后不应再弹）`,
            }
          if ((ctx?.autoFileExecutions ?? 0) < 1)
            return { ok: false, detail: '第二次 edit 未以 trusted(auto) 自动执行' }
          return {
            ok: true,
            detail: `记住 1 次、auto(trusted) ${ctx.autoFileExecutions} 次、need-approval ${ctx.needApprovalClicks} 次`,
          }
        },
      },
    ],
    // 「允许并记住」= 任务信任路径（trusted → autoApprovalSource 'auto'）——首个卡点点记住按钮。
    rememberOnce: true,
    expectDelegateAudit: true,
    // 需要人工授权卡：delegated 模式计划内 edit 自动放行（ADR-015：委托语义），卡不会出现——
    // 运行器在 delegated 下按此标记跳过本任务（语义不适用，不是产品缺陷）。
    needsApprovalCard: true,
  },
  {
    id: 'tool-failure-recovery',
    title: '工具执行失败 → 模型改用 bash 成功后收口（失败恢复路径）',
    prompt: '创建 failed.txt，内容必须是 FAIL-RECOVER-OK，不要其他内容。',
    goal: '创建 failed.txt，内容为 FAIL-RECOVER-OK。',
    plan: {
      summary: '新建 failed.txt 并写入指定内容',
      files: [{ path: 'failed.txt', reason: '用户指定的交付文件' }],
      verification: ['cat failed.txt 核对内容'],
    },
    rounds: [
      // 首个 edit 目标是尚不存在的 failed.txt——edit 必然失败（未找到待替换内容），
      // 产品应把失败结果回灌模型；模型随后改用 write 写入并完成任务（恢复路径）。
      [{ name: 'edit', args: { path: 'failed.txt', old: 'MISSING', new: 'FAIL-RECOVER-OK' } }],
      // 恢复：改用 write 创建文件（清单内自动放行）→ 产物登记 → 完成声明通过。
      [{ name: 'write', args: { path: 'failed.txt', content: 'FAIL-RECOVER-OK' } }],
    ],
    completion: {
      summary: 'failed.txt 已创建并核验内容（首次 edit 失败后改用 write 成功）',
      verification: [{ command: 'cat failed.txt', output: 'FAIL-RECOVER-OK' }],
    },
    checks: [
      fileCheck('failed.txt 内容精确', 'failed.txt', 'FAIL-RECOVER-OK'),
      {
        name: 'edit 失败被记录并完成恢复（tool.failed ≥1）',
        run: (_root, ctx) =>
          (ctx?.toolFailures ?? 0) >= 1
            ? { ok: true, detail: `工具执行失败 ${ctx.toolFailures} 次后恢复完成` }
            : { ok: false, detail: '时间线未记录工具执行失败（失败恢复路径未触发）' },
      },
    ],
    // 失败注入依赖固定剧本（真实模型可能一次写对，无法强制先失败）——真实模式跳过。
    mockOnly: true,
  },
  {
    id: 'bash-produced-file',
    title: 'bash 创建计划内文件：系统对账按文件存在认定已产出',
    prompt: '用 bash 命令创建 produced.txt，内容必须是 BASH-OK，不要其他内容。',
    goal: '用 bash 命令创建 produced.txt，内容为 BASH-OK。',
    plan: {
      summary: '用 bash 写入 produced.txt',
      files: [{ path: 'produced.txt', reason: '用户指定的交付文件' }],
      verification: ['cat produced.txt 核对内容'],
    },
    rounds: [[{ name: 'bash', args: { command: "printf 'BASH-OK' > produced.txt" } }]],
    completion: {
      summary: 'produced.txt 已用 bash 创建并核验',
      verification: [{ command: 'cat produced.txt', output: 'BASH-OK' }],
    },
    checks: [fileCheck('produced.txt 内容精确', 'produced.txt', 'BASH-OK')],
  },
  {
    id: 'reject-resolution',
    title: '拒绝路径：已解决卡被否（还要改）→ 返工动作 → 再次完成对账通过',
    prompt: '创建 resolution.txt，内容必须是 RESOLUTION-OK，不要其他内容。',
    goal: '创建 resolution.txt，内容为 RESOLUTION-OK。',
    plan: {
      summary: '新建 resolution.txt 并写入指定内容',
      files: [{ path: 'resolution.txt', reason: '用户指定的交付文件' }],
      verification: ['cat resolution.txt 核对内容'],
    },
    rounds: [
      // 首轮故意写入草稿 DRAFT——对账通过并弹出已解决卡；脚本点「还要改」拒绝，
      // 随后代表用户发出返工要求（产品只预填输入框，不发消息）。
      [{ name: 'write', args: { path: 'resolution.txt', content: 'DRAFT' } }],
    ],
    // 拒绝后的返工动作：改写为最终内容 → 第二次完成声明 → 对账通过 → 已解决卡确认。
    reworkRounds: [[{ name: 'write', args: { path: 'resolution.txt', content: 'RESOLUTION-OK' } }]],
    completion: {
      summary: 'resolution.txt 已创建并核验内容',
      verification: [{ command: 'cat resolution.txt', output: 'RESOLUTION-OK' }],
    },
    checks: [
      fileCheck('返工后 resolution.txt 内容精确', 'resolution.txt', 'RESOLUTION-OK'),
      {
        name: '首个已解决卡被拒绝（还要改）并继续完成（resolutionRejects ≥1）',
        run: (_root, ctx) =>
          (ctx?.resolutionRejects ?? 0) >= 1
            ? { ok: true, detail: `已解决卡拒绝 ${ctx.resolutionRejects} 次后经返工再次确认` }
            : { ok: false, detail: '时间线/阶段未记录已解决卡拒绝（拒绝路径未触发）' },
      },
    ],
    // 固定剧本模拟「先交草稿再返工」；真实模型可能一次写对，无法强制拒绝路径——真实模式跳过。
    mockOnly: true,
    rejectResolutionOnce: true,
  },
  {
    id: 'network-retry',
    title: '网关网络瞬态故障：连续 2 次断开 → 第 3 次尝试恢复完成',
    prompt: '创建 netfile.txt，内容必须是 NET-OK，不要其他内容。',
    goal: '创建 netfile.txt，内容为 NET-OK。',
    plan: {
      summary: '新建 netfile.txt 并写入指定内容',
      files: [{ path: 'netfile.txt', reason: '用户指定的交付文件' }],
      verification: ['cat netfile.txt 核对内容'],
    },
    rounds: [[{ name: 'write', args: { path: 'netfile.txt', content: 'NET-OK' } }]],
    completion: {
      summary: 'netfile.txt 已创建并核验内容（网络瞬态失败后恢复）',
      verification: [{ command: 'cat netfile.txt', output: 'NET-OK' }],
    },
    checks: [
      fileCheck('netfile.txt 内容精确', 'netfile.txt', 'NET-OK'),
      {
        name: '网关网络瞬态失败 2 次后第 3 次尝试恢复（retry ≥2）',
        run: (_root, ctx) => {
          const retries = ctx?.gatewayRetries ?? 0
          const injected = ctx?.networkFailuresInjected ?? 0
          return retries >= 2 && injected >= 2
            ? {
                ok: true,
                detail: `注入断开 ${injected} 次，网关重试 ${retries} 次后成功收口`,
              }
            : {
                ok: false,
                detail: `注入 ${injected} 次 / 网关重试 ${retries} 次（要求 ≥2/≥2；网络恢复路径未触发）`,
              }
        },
      },
    ],
    // 网络故障依赖 mock 服务器主动断开连接；真实模型无法强制注入——真实模式跳过。
    mockOnly: true,
    networkFailures: 2,
  },
  {
    id: 'network-exhausted',
    title: '网关网络彻底不可达：3 击耗尽 → 错误气泡 → 点「重试」恢复完成',
    prompt: '创建 netdown.txt，内容必须是 NET-DOWN-OK，不要其他内容。',
    goal: '创建 netdown.txt，内容为 NET-DOWN-OK。',
    plan: {
      summary: '新建 netdown.txt 并写入指定内容',
      files: [{ path: 'netdown.txt', reason: '用户指定的交付文件' }],
      verification: ['cat netdown.txt 核对内容'],
    },
    rounds: [[{ name: 'write', args: { path: 'netdown.txt', content: 'NET-DOWN-OK' } }]],
    completion: {
      summary: 'netdown.txt 已创建并核验内容（网络恢复后）',
      verification: [{ command: 'cat netdown.txt', output: 'NET-DOWN-OK' }],
    },
    checks: [
      fileCheck('netdown.txt 内容精确', 'netdown.txt', 'NET-DOWN-OK'),
      {
        name: '3 击耗尽后暴露服务错误事件（conversation.error errorType=service ≥1）',
        run: (_root, ctx) =>
          (ctx?.serviceErrors ?? 0) >= 1
            ? { ok: true, detail: `服务错误事件 ${ctx.serviceErrors} 次` }
            : { ok: false, detail: '时间线未记录 errorType=service 的错误（错误气泡未暴露）' },
      },
      {
        name: '3 击耗尽后错误气泡出现且「重试」成功恢复（retryClicks ≥1）',
        run: (_root, ctx) => {
          const injected = ctx?.networkFailuresInjected ?? 0
          const retries = ctx?.gatewayRetries ?? 0
          const clicks = ctx?.networkRetryClicks ?? 0
          return clicks >= 1 && injected >= 3 && retries >= 2
            ? {
                ok: true,
                detail: `注入断开 ${injected} 次、网关重试 ${retries} 次后暴露错误气泡；点「重试」${clicks} 次后恢复完成`,
              }
            : {
                ok: false,
                detail: `注入 ${injected} 次 / 网关重试 ${retries} 次 / 重试点击 ${clicks} 次（要求 ≥3/≥2/≥1）`,
              }
        },
      },
    ],
    // 同上：连接断开注入依赖 mock，真实模式跳过。
    mockOnly: true,
    networkFailures: 3,
    retryAfterNetworkExhausted: true,
  },
  {
    id: 'network-midstream',
    title: '流中途断网：已输出部分内容后连接断开 → stream-reset 重置 → 重试完成',
    prompt: '创建 midstream.txt，内容必须是 MIDSTREAM-OK，不要其他内容。',
    goal: '创建 midstream.txt，内容为 MIDSTREAM-OK。',
    plan: {
      summary: '新建 midstream.txt 并写入指定内容',
      files: [{ path: 'midstream.txt', reason: '用户指定的交付文件' }],
      verification: ['cat midstream.txt 核对内容'],
    },
    rounds: [[{ name: 'write', args: { path: 'midstream.txt', content: 'MIDSTREAM-OK' } }]],
    completion: {
      summary: 'midstream.txt 已创建并核验内容（流中途断网后重试成功）',
      verification: [{ command: 'cat midstream.txt', output: 'MIDSTREAM-OK' }],
    },
    checks: [
      fileCheck('midstream.txt 内容精确', 'midstream.txt', 'MIDSTREAM-OK'),
      {
        name: '流中途断开触发 stream-reset 并重试成功（reset ≥1 / retry ≥1）',
        run: (_root, ctx) => {
          const drops = ctx?.midstreamDropsInjected ?? 0
          const resets = ctx?.streamResets ?? 0
          const retries = ctx?.gatewayRetries ?? 0
          const residue = ctx?.partialResidue === true
          return drops >= 1 && resets >= 1 && retries >= 1 && !residue
            ? {
                ok: true,
                detail: `中途断开 ${drops} 次，stream-reset ${resets} 次，网关重试 ${retries} 次后完成（半截输出已被重置清除）`,
              }
            : {
                ok: false,
                detail: `断开 ${drops} 次 / stream-reset ${resets} 次 / 重试 ${retries} 次 / 半截残留 ${residue}（要求 ≥1/≥1/≥1 且无残留）`,
              }
        },
      },
    ],
    // 流中途断开依赖 mock 服务器；真实模式跳过。
    mockOnly: true,
    midstreamDropOnce: true,
  },
  {
    id: 'network-auto-retry',
    title: '对话中途断网：写入完成后请求 3 击耗尽 → 产品自动续跑一次恢复 → 已解决',
    prompt: '创建 autoretry.txt，内容必须是 AUTO-RETRY-OK，不要其他内容。',
    goal: '创建 autoretry.txt，内容为 AUTO-RETRY-OK。',
    plan: {
      summary: '新建 autoretry.txt 并写入指定内容',
      files: [{ path: 'autoretry.txt', reason: '用户指定的交付文件' }],
      verification: ['cat autoretry.txt 核对内容'],
    },
    rounds: [[{ name: 'write', args: { path: 'autoretry.txt', content: 'AUTO-RETRY-OK' } }]],
    completion: {
      summary: 'autoretry.txt 已创建并核验内容（对话中途断网后自动续跑成功）',
      verification: [{ command: 'cat autoretry.txt', output: 'AUTO-RETRY-OK' }],
    },
    checks: [
      fileCheck('autoretry.txt 内容精确', 'autoretry.txt', 'AUTO-RETRY-OK'),
      {
        name: '产品自动续跑事件确实触发（conversation.auto_continue ≥1）',
        run: (_root, ctx) =>
          (ctx?.autoContinues ?? 0) >= 1
            ? { ok: true, detail: `自动续跑事件 ${ctx.autoContinues} 次` }
            : { ok: false, detail: '时间线未记录产品自动续跑（零点击可能只是网关重试预算更长）' },
      },
      {
        name: '中途断网 3 击耗尽后无人工点击亦恢复（产品自动续跑）',
        run: (_root, ctx) => {
          const injected = ctx?.networkFailuresInjected ?? 0
          const retries = ctx?.gatewayRetries ?? 0
          const clicks = ctx?.networkRetryClicks ?? 0
          return injected >= 3 && retries >= 2 && clicks === 0
            ? {
                ok: true,
                detail: `写入后注入断开 ${injected} 次、网关重试 ${retries} 次；未人工点「重试」仍恢复完成`,
              }
            : {
                ok: false,
                detail: `注入 ${injected} 次 / 重试 ${retries} 次 / 人工点击 ${clicks} 次（要求 ≥3/≥2/0；自动续跑路径未触发）`,
              }
        },
      },
    ],
    // 同上：连接断开注入依赖 mock，真实模式跳过。
    mockOnly: true,
    networkFailures: 3,
    // 2026-11-24 平台校准：以「写入轮已返回」为注入起点（Mac 上方案确认消息可能仍在排队，
    // auto-continue 按设计让位排队消息）——保证 3 击耗尽发生在写入后的空闲回合。
    networkFailuresAfterWrite: true,
    expectAutoContinue: true,
  },
  {
    // S5 真机 2026-12-01 P1-D/P1-E 的产品回归：确认卡一律用**打字**回答（不点按钮）。
    //
    // 真机证据：打字卡按钮的固定文案（「确认，目标清楚了」/「确认，按方案执行」）曾被判隐式拒绝，
    // 且每次确认还新建一条 title=确认文案的假问题；模型也因看不到确认位而要求用户点按钮。
    // 修复（PR #233）后，本任务要求：
    //   ① 交付内容正确（确认确实生效、模型被放行）；
    //   ② 台账里没有任何以确认文案为标题的问题（打字确认不再造问题）；
    //   ③ 全程 0 次点击确认卡按钮（typedConfirm 驱动真的走了打字通道）。
    // P3b（ADR-024）：合并卡一次打字（目标+方案）+ 已解决卡一次打字。
    id: 'typed-confirm-flow',
    title: '打字确认全流程（合并卡/已解决均以文本确认）',
    prompt: '创建 typed.txt，内容必须是 TYPED-OK，不要其他内容。',
    goal: '创建 typed.txt，内容为 TYPED-OK。',
    plan: {
      summary: '新建 typed.txt 并写入指定内容',
      files: [{ path: 'typed.txt', reason: '用户指定的交付文件' }],
      verification: ['cat typed.txt 核对内容'],
    },
    rounds: [[{ name: 'write', args: { path: 'typed.txt', content: 'TYPED-OK' } }]],
    completion: {
      summary: 'typed.txt 已创建并核验内容',
      verification: [{ command: 'cat typed.txt', output: 'TYPED-OK' }],
    },
    typedConfirm: true,
    checks: [
      fileCheck('typed.txt 内容精确（打字确认后模型确实被执行）', 'typed.txt', 'TYPED-OK'),
      {
        name: '确认全部走打字通道（0 次点击确认卡按钮）',
        run: (_root, ctx) => {
          const clicks = (ctx?.goalClicks ?? 0) + (ctx?.planClicks ?? 0)
          // P3b（ADR-024）：合并卡一次打字 = 目标+方案双确认（goalTypedMs 由同一次打字承载）
          const typed = ctx?.planTypedMs != null && ctx?.goalTypedMs != null ? 1 : 0
          if (typed < 1)
            return {
              ok: false,
              detail: `打字确认未完成（planTyped=${ctx?.planTypedMs} goalTyped=${ctx?.goalTypedMs}）`,
            }
          if (clicks !== 0)
            return { ok: false, detail: `仍点击了 ${clicks} 次确认卡按钮（应为纯打字通道）` }
          return { ok: true, detail: '合并卡确认由打字完成，未点任何确认卡按钮' }
        },
      },
      {
        name: '打字确认不伪造问题（台账无「确认…」标题）',
        run: (_root, ctx) => {
          const titles = ctx?.problemTitles ?? []
          const fake = titles.filter((t) => /^(确认|已解决)$|^(确认，|已解决，)/.test(String(t)))
          return fake.length === 0
            ? { ok: true, detail: `台账 ${titles.length} 条，无确认文案假问题` }
            : { ok: false, detail: `发现假问题：${JSON.stringify(fake)}` }
        },
      },
    ],
  },
  {
    // 2026-12-04：机制上限探针（原 long-mock-depth-41，语义已随用户裁定改写）。
    // **长程任务不应该限制回合**——回合数不是产品终止条件。旧探针验证「第 40 回合弹强制澄清卡」，
    // 该闸门已删除；推进不下去改由 detectChainStall 判定（连续无副作用产出 → 补催 → 转人工）。
    //
    // 新探针：42 轮**每轮都有真实副作用产出**（write 不同文件）→ 一条链跑过旧上限（40 回合）
    // 而不被任何回合数闸门打断，且正常收口到「已解决」卡。若旧 depth>=40 闸门还在，
    // 第 41/42 轮不会执行 → 计划文件 f40/f41 缺失 → verifyCompletion 判 diff:planned-not-produced
    // → 已解决卡不可达 → 探针 FAIL。
    // 注意：不能用只读命令（如 echo）凑轮数——那是「做了但白做」，会触发新加的链停滞判定。
    id: 'long-mock-no-round-cap',
    mockOnly: true, // 42 轮固定剧本——只测机制上限，不适用于真实模型
    title: '长程无回合上限：42 轮持续有产出的工具链跑过旧 40 回合上限并正常交付',
    prompt: '依次创建 f0.txt 到 f41.txt，每轮写一个文件，最后交付。',
    goal: '连续创建 42 个文件并完成交付。',
    plan: {
      summary: '依次创建 42 个文件',
      files: [
        ...Array.from({ length: 42 }, (_, i) => ({ path: `f${i}.txt`, reason: `第 ${i} 步产物` })),
      ],
      verification: ['cat f41.txt'],
    },
    rounds: Array.from({ length: 42 }, (_, i) => [
      { name: 'write', args: { path: `f${i}.txt`, content: `v${i}` } },
    ]),
    completion: {
      summary: '42 个文件已依次创建',
      verification: [{ command: 'cat f41.txt', output: 'v41' }],
    },
    checks: [
      fileCheck('最后一轮产物存在且内容精确（证明第 42 轮真的执行了）', 'f41.txt', 'v41'),
      {
        name: '未出现强制澄清卡（回合数不再是终止条件）',
        run: (_root, ctx) => {
          const n = ctx?.forcedClicks ?? 0
          return n === 0
            ? { ok: true, detail: '强制澄清卡点击 0 次' }
            : { ok: false, detail: `强制澄清卡出现并被点击 ${n} 次（回合数闸门残留）` }
        },
      },
    ],
  },
]

function getTask(id) {
  return TASKS.find((t) => t.id === id) || null
}

module.exports = { TASKS, getTask }
