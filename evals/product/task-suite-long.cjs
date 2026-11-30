// 长程任务集（2026-11-30）：面向真实模型的「多步、多文件、可客观判定」任务。
//
// 与 task-suite.cjs 的区别：
// - task-suite 的任务是**单文件写入**，真实模型一轮就能做完（记录里 write-single 全程 ~2.7s）。
// - 本套任务要求模型自己拆分步骤、创建多个文件、跑命令验证；轮次由模型决定（REAL 模式不走 mock 剧本）。
//
// 设计约束（每条都是为了「能客观判定」）：
// 1. 验收全部读文件内容 / 语法可解析 / 命令可复跑——不看模型说了什么。
// 2. 不依赖网络、不依赖 npm install（沙箱无网、也不想让任务变成「装依赖」）。
// 3. 每个任务的 prompt 只给目标与硬约束，不给步骤——测试的是产品能否承载长程任务，不是模型的提示工程。
//
// 这些任务在 mock 模式下会因 task.rounds 为空而自动跳过（mock 需要固定剧本），
// 因此标 longHorizon: true，运行器只把它们放进 real 模式。

const fs = require('fs')
const path = require('path')
const { execFileSync } = require('child_process')

// 2026-11-30：判定器跑在 Electron 主进程里，process.execPath 是 Electron 二进制，
// 不是 node。直接拿它执行用户脚本会以「Electron 应用」身份启动——脚本照样跑、
// 输出照样打印，但事件循环守着 GUI/主进程永不退出 → 判定器 20s 超时误判失败
// （真跑第一次就踩到：stdout 完整正确，进程却直到被 SIGTERM）。
// ELECTRON_RUN_AS_NODE=1 让它以纯 Node 模式运行，跑完即退出。
const NODE_ENV = { ...process.env, ELECTRON_RUN_AS_NODE: '1' }

/** 以纯 Node 模式同步执行一个脚本；返回 stdout，超时/失败抛错给调用方处理。 */
function runNodeSync(scriptPath, cwd, timeout = 20000) {
  return execFileSync(process.execPath, [scriptPath], {
    cwd,
    encoding: 'utf8',
    timeout,
    env: NODE_ENV,
  })
}

/** 以纯 Node 模式执行一段内联脚本（-e）；同上，必须带 ELECTRON_RUN_AS_NODE。 */
function runNodeEvalSync(code, cwd, timeout = 20000) {
  return execFileSync(process.execPath, ['-e', code], {
    cwd,
    encoding: 'utf8',
    timeout,
    env: NODE_ENV,
  })
}

function readIfExists(root, rel) {
  const p = path.join(root, rel)
  if (!fs.existsSync(p)) return null
  return fs.readFileSync(p, 'utf8')
}

/** 文件存在且满足断言 */
function fileAssert(name, rel, assert) {
  return {
    name,
    run: (root) => {
      const text = readIfExists(root, rel)
      if (text === null) return { ok: false, detail: `${rel} 缺失` }
      try {
        const r = assert(text)
        return r === true ? { ok: true, detail: `${rel} 通过` } : { ok: false, detail: r }
      } catch (e) {
        return { ok: false, detail: `${rel} 断言异常：${String(e && e.message ? e.message : e)}` }
      }
    },
  }
}

/** 多个文件都必须存在 */
function filesExist(name, rels) {
  return {
    name,
    run: (root) => {
      const missing = rels.filter((r) => readIfExists(root, r) === null)
      return missing.length === 0
        ? { ok: true, detail: `${rels.length} 个文件均存在` }
        : { ok: false, detail: `缺失：${missing.join(', ')}` }
    },
  }
}

/** 用 node 实际执行一个脚本，核对退出码与标准输出 */
function nodeRunsAndPrints(name, rel, expected) {
  return {
    name,
    run: (root) => {
      // 2026-11-30：root 必须是绝对路径。原来直接 path.join(root, rel) 再交给 cwd 解析，
      // 调用方传相对路径时会拼成 root/root/rel（本仓库第一次真跑就踩到）。
      const base = path.resolve(root)
      const p = path.join(base, rel)
      if (!fs.existsSync(p)) return { ok: false, detail: `${rel} 缺失` }
      try {
        const out = runNodeSync(p, base)
        const okOut = out.includes(expected)
        return okOut
          ? { ok: true, detail: `node ${rel} 输出含 ${JSON.stringify(expected)}` }
          : { ok: false, detail: `输出不含 ${JSON.stringify(expected)}：${out.slice(0, 200)}` }
      } catch (e) {
        const out = String((e && e.stdout) || '')
        // 2026-11-30：超时要单独报——否则「stdout 正确、status=null」会被打印成
        // 「执行失败（exit null）」，掩盖真正原因（进程没在 20s 内退出，例如残留句柄）。
        const timedOut = e && (e.code === 'ETIMEDOUT' || e.signal === 'SIGTERM')
        return {
          ok: false,
          detail: timedOut
            ? `node ${rel} 20s 内未退出（超时被终止）——输出：${out.slice(0, 200)}`
            : `node ${rel} 执行失败（exit ${e && e.status}）：${out.slice(0, 200)}${String(
                (e && e.stderr) || '',
              ).slice(0, 200)}`,
        }
      }
    },
  }
}

const TASKS_LONG = [
  {
    id: 'long-csv-report',
    title: '长程：CSV 数据清洗 + 汇总报告 + 可复跑脚本',
    longHorizon: true,
    // 预置输入（harness 在项目目录创建后写入；模型动手前即存在）
    seed: {
      'data.csv':
        'name,dept,amount\nAlice,Sales,100\nBob,Engineering,\nCarol,Sales,250\nDave,Engineering,180\n',
    },
    prompt: [
      '做一个小工具，目录里已经有一个 data.csv，内容如下（你可以用 read 或 bash 查看）：',
      'name,dept,amount',
      'Alice,Sales,100',
      'Bob,Engineering,,',
      'Carol,Sales,250',
      'Dave,Engineering,180',
      '',
      '要求：',
      '1. 写一个 report.js（Node.js，不装任何依赖），读取同目录的 data.csv；',
      '2. 缺失的 amount 按 0 处理；',
      '3. 按 dept 汇总 total 与 count，按 total 从大到小排序；',
      '4. 输出到 summary.json，格式必须是 {"departments":[{"dept":"...","total":N,"count":N}]}；',
      '5. 在控制台打印每个部门一行 "dept: total (count)"；',
      '6. 用 bash 实际运行 node report.js 验证它能跑通，然后把输出贴给我。',
      '',
      '完成后调用 report_completion，证据里要包含你实际执行 node report.js 的命令与输出。',
    ].join('\n'),
    goal: '用 Node.js 清洗 data.csv 并生成按部门汇总的 summary.json，同时提供可复跑脚本与运行证据。',
    checks: [
      filesExist('交付文件齐全（report.js / summary.json）', ['report.js', 'summary.json']),
      fileAssert('summary.json 结构正确且汇总数值精确', 'summary.json', (t) => {
        let o
        try {
          o = JSON.parse(t)
        } catch {
          return 'summary.json 不是合法 JSON'
        }
        const depts = o && o.departments
        if (!Array.isArray(depts)) return 'summary.json 缺少 departments 数组'
        const got = depts.map((d) => `${d.dept}:${d.total}:${d.count}`)
        // 期望：Engineering 180/2、Sales 350/2，按 total 降序
        const want = ['Sales:350:2', 'Engineering:180:2']
        if (got.length !== want.length) return `部门数不符：${JSON.stringify(got)}`
        for (let i = 0; i < want.length; i++) {
          if (got[i] !== want[i]) return `第 ${i + 1} 项应为 ${want[i]}，实际 ${got[i]}`
        }
        return true
      }),
      nodeRunsAndPrints('report.js 可复跑且打印部门汇总', 'report.js', 'Sales: 350 (2)'),
    ],
  },
  {
    id: 'long-refactor-module',
    title: '长程：拆分单文件为多模块 + 保持行为不变',
    longHorizon: true,
    seed: {
      'math.js':
        'function add(a, b) { return a + b }\n' +
        'function subtract(a, b) { return a - b }\n' +
        'function multiply(a, b) { return a * b }\n' +
        'module.exports = { add, subtract, multiply }\n',
    },
    prompt: [
      '目录里有一个 math.js，内容如下（你可以用 read 查看）：',
      '',
      'function add(a, b) { return a + b }',
      'function subtract(a, b) { return a - b }',
      'function multiply(a, b) { return a * b }',
      'module.exports = { add, subtract, multiply }',
      '',
      '要求：',
      '1. 把加减乘拆成三个文件 add.js / subtract.js / multiply.js，各自 module.exports 单个函数；',
      '2. math.js 改为从这三个文件再导出（module.exports = { add, subtract, multiply }），对外行为完全不变；',
      '3. 写一个 check.js，require 这三个模块并验证几组值：add(2,3)===5、subtract(9,4)===5、multiply(6,7)===42；',
      '   全部通过打印 ALL-PASS，任一不符打印 FAIL 并以非零码退出；',
      '4. 用 bash 运行 node check.js，确认打印 ALL-PASS。',
      '',
      '完成后调用 report_completion，证据里要有 node check.js 的实际输出。',
    ].join('\n'),
    goal: '把 math.js 拆成三个模块并保持导出行为不变，附加 check.js 自测通过。',
    checks: [
      filesExist('五个文件齐全（原文件+三模块+自测）', [
        'add.js',
        'subtract.js',
        'multiply.js',
        'math.js',
        'check.js',
      ]),
      nodeRunsAndPrints('check.js 自测通过（ALL-PASS）', 'check.js', 'ALL-PASS'),
      {
        name: 'math.js 仍对外导出三个函数（拆分后行为不变）',
        run: (root) => {
          const p = path.join(root, 'math.js')
          if (!fs.existsSync(p)) return { ok: false, detail: 'math.js 缺失' }
          try {
            const out = runNodeEvalSync(
              "const m=require('./math.js');" +
                "const ok=typeof m.add==='function'&&typeof m.subtract==='function'&&typeof m.multiply==='function'&&m.add(1,2)===3&&m.subtract(5,3)===2&&m.multiply(2,3)===6;" +
                "console.log(ok?'EXPORTS-OK':'EXPORTS-BAD')",
              path.resolve(root),
            )
            return out.includes('EXPORTS-OK')
              ? { ok: true, detail: 'math.js 导出与行为不变' }
              : { ok: false, detail: `导出行为不符：${out.slice(0, 200)}` }
          } catch (e) {
            return {
              ok: false,
              detail: `检查失败：${String((e && e.stderr) || (e && e.message) || e).slice(0, 200)}`,
            }
          }
        },
      },
    ],
  },
  {
    id: 'long-fix-bug-suite',
    title: '长程：读测试→定位缺陷→修源码→全绿',
    longHorizon: true,
    seed: {
      'calc.js':
        'function average(nums) { return nums.reduce((a, b) => a + b, 0) / nums.length }\n' +
        'function max(nums) { return nums.reduce((a, b) => (a > b ? a : b), 0) }\n' +
        'function clamp(n, lo, hi) { return Math.min(hi, Math.max(lo, n)) }\n' +
        'module.exports = { average, max, clamp }\n',
      'calc.test.js': [
        "const assert = require('assert')",
        "const { average, max, clamp } = require('./calc.js')",
        '',
        'const results = []',
        'function t(name, fn) {',
        '  try { fn(); results.push([name, true]) } catch (e) { results.push([name, false, e.message]) }',
        '}',
        '',
        "t('average([2,4,6]) === 4', () => assert.strictEqual(average([2, 4, 6]), 4))",
        "t('clamp(15,0,10) === 10', () => assert.strictEqual(clamp(15, 0, 10), 10))",
        "t('clamp(-3,0,10) === 0', () => assert.strictEqual(clamp(-3, 0, 10), 0))",
        '// 下面两条就是当前失败的缺陷',
        "t('max([]) === null', () => assert.strictEqual(max([]), null))",
        "t('max([-5,-2,-9]) === -2', () => assert.strictEqual(max([-5, -2, -9]), -2))",
        '',
        'const failed = results.filter((r) => !r[1])',
        "for (const r of results) console.log((r[1] ? 'PASS ' : 'FAIL ') + r[0])",
        "if (failed.length) { console.log('FAILED ' + failed.length + '/' + results.length); process.exit(1) }",
        "console.log('ALL-PASS')",
        '',
      ].join('\n'),
    },
    prompt: [
      '目录里有 calc.js 与 calc.test.js，测试全部失败。你的任务是读测试、定位 bug、修 calc.js，让测试全绿。',
      '',
      'calc.js 内容（先用 read 确认实际内容）：',
      'function average(nums) { return nums.reduce((a, b) => a + b, 0) / nums.length }',
      'function max(nums) { return nums.reduce((a, b) => (a > b ? a : b), 0) }',
      'function clamp(n, lo, hi) { return Math.min(hi, Math.max(lo, n)) }',
      'module.exports = { average, max, clamp }',
      '',
      'calc.test.js 里有一条断言指出：对空数组 max 应返回 null 而不是 0；对全负数组 max 也应返回最大值（不能因为初始值 0 而出错）。',
      '',
      '要求：',
      '1. 修改 calc.js 修好这两个缺陷，不要改测试文件；',
      '2. 用 bash 运行 node calc.test.js，确认输出 ALL-PASS；',
      '3. 其他函数（average/clamp）行为不能被破坏。',
      '',
      '完成后调用 report_completion，证据里要有 node calc.test.js 的实际输出。',
    ].join('\n'),
    goal: '修复 calc.js 中 max 对空数组与全负数组的错误行为，使 calc.test.js 全绿。',
    checks: [
      nodeRunsAndPrints('calc.test.js 全绿（ALL-PASS）', 'calc.test.js', 'ALL-PASS'),
      {
        name: 'calc.js 对空数组返回 null、对全负数组返回正确最大值、其他函数未破坏',
        run: (root) => {
          const p = path.join(root, 'calc.js')
          if (!fs.existsSync(p)) return { ok: false, detail: 'calc.js 缺失' }
          try {
            const out = runNodeEvalSync(
              "const c=require('./calc.js');" +
                'const r=[c.max([])===null,c.max([-5,-2,-9])===-2,c.average([2,4,6])===4,c.clamp(15,0,10)===10,c.clamp(-3,0,10)===0];' +
                "console.log(r.every(Boolean)?'FIX-OK':'FIX-BAD:'+JSON.stringify(r))",
              path.resolve(root),
            )
            return out.includes('FIX-OK')
              ? { ok: true, detail: '修复正确且未破坏其他函数' }
              : { ok: false, detail: out.slice(0, 200) }
          } catch (e) {
            return {
              ok: false,
              detail: `检查失败：${String((e && e.stderr) || (e && e.message) || e).slice(0, 200)}`,
            }
          }
        },
      },
    ],
  },
  {
    id: 'long-second-task-isolation',
    title: '长程：一个任务收口后再开新任务，两边的产物与状态互不污染',
    longHorizon: true,
    // 2026-11-30：现有任务都是一条线性路径。这条压「新建任务」——换新 sessionId 时
    // 确认位必须归零（否则新任务的方案卡不弹、写入门提前放行），而旧任务的文件必须还在。
    seed: {},
    prompt: [
      '写一个 hello.js（零依赖），打印 HELLO-FIRST；然后用 bash 运行它确认输出。',
      '完成后调用 report_completion，证据里要有运行输出。',
    ].join('\n'),
    secondTask: {
      prompt: [
        '写一个 world.js（零依赖），打印 WORLD-SECOND；然后用 bash 运行它确认输出。',
        '不要修改或删除 hello.js。完成后调用 report_completion，证据里要有运行输出。',
      ].join('\n'),
    },
    goal: '先交付 hello.js（打印 HELLO-FIRST），再新建一个任务交付 world.js（打印 WORLD-SECOND），两边互不影响。',
    checks: [
      {
        name: '第一回合产物还在（hello.js 输出 HELLO-FIRST）',
        run: (root) => {
          const p = path.join(path.resolve(root), 'hello.js')
          if (!fs.existsSync(p)) return { ok: false, detail: 'hello.js 缺失（旧任务产物被清掉了）' }
          try {
            const out = runNodeSync(p, path.resolve(root))
            return out.includes('HELLO-FIRST')
              ? { ok: true, detail: 'hello.js 输出正确且未被第二任务影响' }
              : { ok: false, detail: `输出不含 HELLO-FIRST：${out.slice(0, 120)}` }
          } catch (e) {
            return { ok: false, detail: `执行失败：${String(e && e.message).slice(0, 150)}` }
          }
        },
      },
      nodeRunsAndPrints(
        '第二回合产物正确（world.js 输出 WORLD-SECOND）',
        'world.js',
        'WORLD-SECOND',
      ),
      {
        // 实测（2026-11-30）：「新问题」只换会话，不换项目目录——rootPath 仍在，
        // handleUserMessage 的 `if (!rootPath && onProjectCreated)` 不成立。
        // 所以两个任务的产物落在同一目录，这是产品有意设计（同一项目处理多个问题）。
        name: '两个任务在同一项目目录下共存（产品语义：换问题不换项目）',
        run: (_root, ctx) => {
          const dirs = ctx?.projectDirs ?? []
          return dirs.length === 1
            ? { ok: true, detail: `单一项目目录 ${path.basename(dirs[0])}——两个问题的产物共存` }
            : {
                ok: false,
                detail: `预期 1 个项目目录，实际 ${dirs.length} 个（与产品语义不符）`,
              }
        },
      },
      {
        name: '第二回合确实重新走了目标确认（确认位未从上一任务继承）',
        run: (_root, ctx) => {
          const st = ctx?.secondStages
          return st && st.goalClickedMs !== null && st.planClickedMs !== null
            ? {
                ok: true,
                detail: `第二回合目标卡 ${st.goalClickedMs}ms、方案卡 ${st.planClickedMs}ms——未跳过确认`,
              }
            : {
                ok: false,
                detail: '第二回合没有走完整确认（确认位可能从上一任务继承，写入门提前放行）',
              }
        },
      },
    ],
  },
]

module.exports = { TASKS_LONG }
