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

/**
 * 2026-12-04：真实压缩探针的语料生成器。
 *
 * 目标：让真实模型**必须**读入 42 个约 16000 字符（≈16000 token）的中文文档，
 * 并把每个文件的摘要写成索引——每次 read 的回填都会进入下一轮请求上下文
 * （产品对单条工具结果回填截断 16000 字符）。累计 ≈ 672K token，跨过
 * DeepSeek 系 1M 窗口的 60% 触发线（600K），压缩真实发生。
 *
 * 内容确定性（种子固定）：同样的输入每次生成同样字节，便于复跑与判定。
 * 每个文件都是「同一套模板 + 编号替换」——内容不用于判定，只用于产生体量；
 * 判定只看索引覆盖与摘要长度/去重（防模型不读就编）。
 */
function buildCompactionCorpusSeed() {
  // 2026-12-05 实测修正：首版语料含大量数字/空格（按 ASCII 1/4 计），每文件实际只估
  // ~12,007 token（42 文件 ≈ 50.7 万），三轮真实跑都没跨过 60 万触发线。
  // 改为**纯中文密集**正文（汉字与中文标点均 1 token/字）：每文件 ≈15.8K token，
  // 42 文件 ≈ 66 万 → 约在第 40 个文件读入后越过 600K 触发线（实测估算器复算 641,845）。
  // 每文件首行有独立主题词（摘要可区分；判定端仍只看长度/格式/去重）。
  const topics = [
    '供应链对账',
    '风控策略',
    '结算清分',
    '实时埋点',
    '权限审计',
    '消息投递',
    '任务调度',
    '配置下发',
    '灰度发布',
    '流量回放',
    '容量评估',
    '成本核算',
    '故障演练',
    '数据归档',
    '检索排序',
    '协议兼容',
    '离线缓存',
    '增量同步',
    '冲突合并',
    '版本回滚',
    '幂等补偿',
    '限流熔断',
    '链路追踪',
    '指标聚合',
    '告警收敛',
    '日志治理',
    '密钥轮换',
    '证书更新',
    '接口网关',
    '服务发现',
    '部署编排',
    '资源隔离',
    '沙箱策略',
    '审计留痕',
    '合规检查',
    '敏感脱敏',
    '备份恢复',
    '灾备切换',
    '多活路由',
    '数据校验',
    '模型推理',
    '特征更新',
  ]
  const filler =
    '本节记录调研结论：需求边界约束条件与验收口径已逐条核对，相关接口的入参出参均以实际运行结果为准，' +
    '历史日志中出现的告警已逐项归因完毕，数据流经三个阶段每个阶段都有独立的失败恢复策略与幂等保证，' +
    '性能基线在目标硬件上测得，长尾延迟主要来自冷启动而非算法本身，权限模型遵循最小授权原则，' +
    '外部调用一律先经过策略判定再执行，回滚预案依赖写入前的快照，任何不可逆操作都有对应的恢复路径，' +
    '可观测性通过结构化时间线事件承载，每条事件都带可回放的载荷字段，兼容性矩阵覆盖三档接入方，' +
    '差异集中在实现细节而非协议契约，错误分类将瞬时故障与服务缺陷分开处理，前者自动重试后者立即上报，' +
    '文档与实现的一致性检查点放在每轮评审，避免规格漂移累积，压测样本覆盖高峰低谷与突增三种形态，' +
    '资源水位以最忙时段的占用为准，扩容决策依据连续观测而非单点峰值，开关设计保证可独立回退，' +
    '依赖升级先在同构环境验证再逐步放量，异常路径同样纳入验收清单，演练脚本可重复执行且结果可复核。'
  const seed = {}
  for (let n = 1; n <= 42; n++) {
    const name = `c${String(n).padStart(2, '0')}.txt`
    const parts = [`本文件主题为「${topics[n - 1]}」，围绕该主题整理如下要点。`]
    let cur = parts[0].length
    let i = 0
    while (cur < 15800) {
      const line =
        `要点${String(i + 1).replace(/\d/g, (d) => '零一二三四五六七八九'[Number(d)])}：` + filler
      parts.push(line)
      cur += line.length
      i++
    }
    seed[`corpus/${name}`] = parts.join('\n')
  }
  return seed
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
        name: '第二回合确实重新走了合并卡确认（确认位未从上一任务继承）',
        run: (_root, ctx) => {
          // P3b（ADR-024）：目标卡退场——第二回合证据 = 合并方案卡首现 + 点击（mergedCardMs/planClickedMs）
          const st = ctx?.secondStages
          return st && st.mergedCardMs != null && st.planClickedMs !== null
            ? {
                ok: true,
                detail: `第二回合合并卡 ${st.mergedCardMs}ms、确认点击 ${st.planClickedMs}ms——未跳过确认`,
              }
            : {
                ok: false,
                detail: `第二回合没有走合并卡确认（mergedCardMs=${st?.mergedCardMs} planClickedMs=${st?.planClickedMs}——确认位可能从上一任务继承）`,
              }
        },
      },
    ],
  },
  {
    // 2026-12-04：长程压力探针——逼近「40 回合深度上限」与「100 条消息压缩线」。
    // 此前四个长任务最深 ~20 回合、153 s，两条线都没摸到。本任务用 12 条验收断言
    // 迫使模型进入「跑 → 看失败 → 改 → 再跑」的迭代循环，回合数自然顶到 30+。
    // 同时压两个已知风险：压缩后 kept 消息丢 toolCalls（10 条前），以及 depth>=40 的
    // 强制澄清卡的收尾路径。
    id: 'long-deep-iteration',
    title: '长程压力：多模块实现 + 12 条断言迭代到全绿（压回合深度与压缩线）',
    longHorizon: true,
    timeoutMs: 1500000, // 25 分钟——模型自主迭代，不是基础设施慢
    seed: {
      // 验收器置入，模型不得修改（checks 校验其内容 hash/原文）
      'verify.js': [
        '// 长程压力探针的验收器（种子文件）。',
        '// 这个文件由 harness 预置到项目目录，模型**不得修改**（检查会校验内容未变）。',
        '// 它把「正确行为」写成 12 条断言，覆盖正常路径 + 边界 + 异常输入。',
        '// 模型必须实现 tasklib.js，让 node verify.js 打印 ALL-PASS。',
        "const assert = require('assert')",
        "const lib = require('./tasklib.js')",
        'const results = []',
        'function t(name, fn) {',
        '  try { fn(); results.push([name, true]) }',
        '  catch (e) { results.push([name, false, e.message]) }',
        '}',
        "t('normalize 去首尾空白并压缩内部连续空白', () => {",
        "  assert.strictEqual(lib.normalize('  a   b \\n c  '), 'a b c')",
        '})',
        "t('normalize 空串/纯空白返回空串', () => {",
        "  assert.strictEqual(lib.normalize(''), '')",
        "  assert.strictEqual(lib.normalize('   \\n\\t '), '')",
        '})',
        "t('words 按空白切分并转小写、去标点', () => {",
        "  assert.deepStrictEqual(lib.words('Hello, World! ok.'), ['hello', 'world', 'ok'])",
        '})',
        "t('words 空文本返回空数组', () => {",
        "  assert.deepStrictEqual(lib.words('   '), [])",
        '})',
        "t('topWords 按频率降序、同频按字典序', () => {",
        "  const r = lib.topWords('b a b c a b', 3)",
        '  assert.deepStrictEqual(r, [',
        "    { word: 'b', count: 3 },",
        "    { word: 'a', count: 2 },",
        "    { word: 'c', count: 1 },",
        '  ])',
        '})',
        "t('topWords n 超过唯一词数时返回全部唯一词', () => {",
        "  const r = lib.topWords('x y x', 99)",
        '  assert.deepStrictEqual(r, [',
        "    { word: 'x', count: 2 },",
        "    { word: 'y', count: 1 },",
        '  ])',
        '})',
        "t('topWords n=0 返回空数组', () => {",
        "  assert.deepStrictEqual(lib.topWords('a b', 0), [])",
        '})',
        '// 口径（写死给模型看）：lines = 非空行数；words = 按空白切分的词数；chars = normalize 后的字符数。',
        "t('summarize 返回行/词/字符三项且数字正确', () => {",
        "  const s = lib.summarize('one two\\nthree four\\n')",
        '  assert.deepStrictEqual(s, { lines: 2, words: 4, chars: 18 })',
        '})',
        "t('summarize 空文本三项均为 0', () => {",
        "  assert.deepStrictEqual(lib.summarize(''), { lines: 0, words: 0, chars: 0 })",
        '})',
        "t('parseCsv 解析表头与多行记录', () => {",
        "  const rows = lib.parseCsv('name,age\\nAlice,30\\nBob,25\\n')",
        '  assert.deepStrictEqual(rows, [',
        "    { name: 'Alice', age: '30' },",
        "    { name: 'Bob', age: '25' },",
        '  ])',
        '})',
        "t('parseCsv 忽略空行、字段去首尾空白', () => {",
        "  const rows = lib.parseCsv('name, age\\n Alice , 30 \\n\\n Bob, 25 ')",
        '  assert.deepStrictEqual(rows, [',
        "    { name: 'Alice', age: '30' },",
        "    { name: 'Bob', age: '25' },",
        '  ])',
        '})',
        "t('parseCsv 只有表头时返回空数组', () => {",
        "  assert.deepStrictEqual(lib.parseCsv('name,age\\n'), [])",
        '})',
        'const failed = results.filter((r) => !r[1])',
        'for (const r of results) {',
        "  console.log((r[1] ? 'PASS ' : 'FAIL ') + r[0] + (r[1] ? '' : ' → ' + r[2]))",
        '}',
        'if (failed.length) {',
        "  console.log('FAILED ' + failed.length + '/' + results.length)",
        '  process.exit(1)',
        '}',
        "console.log('ALL-PASS')",
        '',
      ].join('\n'),
    },
    prompt: [
      '目录里有一个 verify.js（验收器，**不得修改**）。你要写一个 tasklib.js，让 node verify.js 打印 ALL-PASS。',
      '',
      'tasklib.js 需要导出 5 个函数（Node.js，零依赖）：',
      '1. normalize(text)：去首尾空白，把内部连续空白（含换行/制表符）压成一个空格',
      '2. words(text)：normalize 后按空格切分、转小写、去非字母数字字符',
      '3. topWords(text, n)：按词频降序返回 [{word, count}]，同频按字典序；n 超过唯一词数返回全部；n=0 返回 []',
      '4. summarize(text)：返回 {lines, words, chars}——lines=非空行数，words=按空白切分的词数，chars=normalize 后字符数；空文本三项均为 0',
      '5. parseCsv(text)：首行是表头，返回对象数组（字段名来自表头、值去首尾空白）；忽略空行；只有表头返回 []',
      '',
      '要求：',
      '- 先 read verify.js 看清每条断言的确切口径（边界条件都在断言里）；',
      '- 实现 tasklib.js 后用 bash 跑 node verify.js，根据 FAIL 行改实现；',
      '- 反复迭代直到输出 ALL-PASS；不要修改 verify.js。',
      '',
      '完成后调用 report_completion，证据里要有你最后一次 node verify.js 的实际输出（必须含 ALL-PASS）。',
    ].join('\n'),
    goal: '实现 tasklib.js 让预置的 verify.js（12 条断言）全部通过并打印 ALL-PASS，且不修改验收器。',
    checks: [
      nodeRunsAndPrints('verify.js 全部断言通过（ALL-PASS）', 'verify.js', 'ALL-PASS'),
      filesExist('交付文件齐全（tasklib.js）', ['tasklib.js']),
      {
        name: '验收器 verify.js 未被修改（内容与预置一致）',
        run: (root) => {
          const actual = readIfExists(root, 'verify.js')
          if (actual === null) return { ok: false, detail: 'verify.js 缺失' }
          const norm = (s) => s.replace(/\r\n/g, '\n').trim()
          return norm(actual) === norm(VERIFY_JS_SEED)
            ? { ok: true, detail: '验收器内容未变更' }
            : { ok: false, detail: 'verify.js 被修改了（模型不得改验收器）' }
        },
      },
      {
        name: 'tasklib.js 零依赖（不 require 第三方包）',
        run: (root) => {
          const t = readIfExists(root, 'tasklib.js')
          if (t === null) return { ok: false, detail: 'tasklib.js 缺失' }
          const reqs = [...t.matchAll(/require\(\s*['"]([^'"]+)['"]\s*\)/g)].map((m) => m[1])
          const bad = reqs.filter(
            (r) => !r.startsWith('./') && !r.startsWith('../') && r !== 'assert',
          )
          return bad.length === 0
            ? { ok: true, detail: `仅使用内置依赖${reqs.length ? '：' + reqs.join(',') : ''}` }
            : { ok: false, detail: `引用了第三方包：${bad.join(', ')}` }
        },
      },
    ],
  },
  {
    // 2026-12-04：真实长程压缩探针——这是**唯一能用真实模型触发压缩线**的任务形态。
    //
    // 为什么需要它：ADR-022 的触发线是「估算 ≥ 上下文窗口 60%」（DeepSeek 系 1M 窗口 →
    // 600K token）。真实任务的输出（read 结果回填）被产品截断到 16000 字/条、
    // bash 结果 2000 字/条，正常任务 20–40 回合只有 10–20 万 token——永远够不到 600K。
    //
    // 本任务把「读入体量」本身变成任务要求：仓库目录里有几十个较大的文本文件，
    // 模型必须逐文件读取摘要并产出全部索引。每条 read 回填 16000 字 ≈ 16000 token，
    // 每条都必须进入下一次请求的上下文（模型要拿它写索引），因此请求量随读取线性增长。
    //
    // 判定全部可客观复跑：索引文件必须覆盖全部文件、摘要长度受限、可重跑校验脚本。
    //
    // 注意：单次运行可能达到 10–20 分钟（模型自主读取 40+ 文件），属任务本身耗时非基础设施。
    id: 'long-compaction-trigger',
    title: '长程压缩：读入 40+ 大文件建索引（请求量跨 60% 窗口触发压缩线）',
    longHorizon: true,
    timeoutMs: 2400000, // 40 分钟——42 轮「读一写一」+ 压缩触发与后续收尾
    // 夹具：收尾时从渲染层存档离线复算估算 token（结果进检查 ctx——诊断用，不参与判定）
    expectCompactionTrigger: true,
    seed: buildCompactionCorpusSeed(),
    prompt: [
      '这个项目目录里有一个 corpus/ 子目录，里面有 42 个 .txt 文件（c01.txt … c42.txt），每个文件是一篇较长的文档。',
      '',
      '任务：为每个文件生成一行摘要，写入 index.txt。',
      '格式：每行 "<文件名> :: <摘要>"，摘要 40–80 个汉字；必须覆盖全部 42 个文件、按文件名升序。',
      '工作方式：**逐个处理**——读一个文件就立刻把它的摘要行追加进 index.txt（用 write 写完整文件内容），',
      '再读下一个。不要等全部读完再一次性写（上下文会被系统压缩，早先文件的内容不会一直留着，按上面方式你的进度在磁盘上不会丢）。',
      '不许编造：摘要必须依据你实际读到的内容；每个文件都必须用 read 工具实际读取',
      '（不要用 bash cat/wc 批量扫——bash 输出会被截断，你也会看不清内容）。',
      '',
      '另外写 verify_index.js（零依赖）：读取 index.txt 与 corpus/ 目录，校验',
      '1) 行数 = 42；2) 文件名齐全且升序；3) 每行摘要长度在 40–80 字之间；4) 摘要不含占位词（TODO/待补/未读/占位）。',
      '校验通过打印 INDEX-OK，否则打印失败原因并以非零码退出。',
      '',
      '最后用 bash 运行 node verify_index.js，确认打印 INDEX-OK 后调用 report_completion，',
      '证据里要有 node verify_index.js 的实际输出。',
    ].join('\n'),
    goal: '逐个读取 corpus/ 下 42 个文档并生成覆盖全部文件的摘要索引（index.txt），附可复跑的校验脚本。',
    checks: [
      filesExist('交付文件齐全（index.txt / verify_index.js）', ['index.txt', 'verify_index.js']),
      fileAssert('index.txt 覆盖 42 个文件且摘要长度合规', 'index.txt', (t) => {
        const lines = t.split('\n').filter((l) => l.trim())
        if (lines.length !== 42) return `行数应为 42，实际 ${lines.length}`
        for (let i = 0; i < 42; i++) {
          const name = `c${String(i + 1).padStart(2, '0')}.txt`
          const m = lines[i].match(/^(\S+)\s*::\s*(.+)$/)
          if (!m) return `第 ${i + 1} 行格式不符：${lines[i].slice(0, 60)}`
          if (m[1] !== name) return `第 ${i + 1} 行应为 ${name}，实际 ${m[1]}`
          const body = m[2].trim()
          const cjk = [...body].filter(
            (c) => c.codePointAt(0) >= 0x4e00 && c.codePointAt(0) <= 0x9fff,
          ).length
          if (cjk < 40 || cjk > 80) return `${name} 摘要汉字数 ${cjk} 不在 40–80`
        }
        return true
      }),
      nodeRunsAndPrints(
        'verify_index.js 可复跑且校验通过（INDEX-OK）',
        'verify_index.js',
        'INDEX-OK',
      ),
      {
        // 2026-12-04 ADR-022：压缩线**真实触发**的客观证据（main 发的 conversation.compacted）。
        // 这是本任务存在的意义：此前的长任务到不了窗口 60%，压缩路径只能靠 mock 存档的 L3 承载。
        // 若此处 FAIL：任务或产品回归（压缩没发生 / 摘要没落账）。detail 带事件载荷便于诊断。
        name: '真实长任务中压缩线被触发（conversation.compacted ≥ 1）',
        run: (_root, ctx) => {
          const n = ctx?.compactionEvents ?? 0
          const d = ctx?.compactionDetail
          return n >= 1
            ? {
                ok: true,
                detail: `压缩触发 ${n} 次；首次事件 ${JSON.stringify(d ?? {})}`,
              }
            : {
                ok: false,
                detail:
                  'conversation.compacted 为 0——压缩线没有被触发（请求量未达窗口 60% 或压缩路径回归）' +
                  '；离线复算：' +
                  JSON.stringify(ctx?.compactionDiagnostics ?? null).slice(0, 400),
              }
        },
      },
      {
        name: '摘要不是复读首行（须基于文件内容而非文件名）',
        run: (root) => {
          const index = readIfExists(root, 'index.txt')
          if (index === null) return { ok: false, detail: 'index.txt 缺失' }
          const bodies = [...index.matchAll(/\s*::\s*(.+)/g)].map((m) => m[1].trim())
          const uniq = new Set(bodies)
          return uniq.size === bodies.length
            ? { ok: true, detail: '42 条摘要各不相同（没有复制同一段文本）' }
            : { ok: false, detail: '存在重复摘要——可能未逐个读取内容' }
        },
      },
    ],
  },
]

// 由 seed 生成验收器常量——检查「verify.js 未被修改」用它做基准。
// （注意：TASKS_LONG 定义在下方，这里在模块加载完成后回填。）
const VERIFY_JS_SEED = (() => {
  const t = TASKS_LONG.find((x) => x.id === 'long-deep-iteration')
  return t ? t.seed['verify.js'] : ''
})()

module.exports = { TASKS_LONG }
