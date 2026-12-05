// L1 领域测试：PlannedFilesStore（IPlannedFilesRepository 实现——D3 计划清单持久化）
// ADR-005：main 权威 + 落盘持久化 + 批准事实跨重启；追加幂等（04 §1.3 不变式）；损坏容错（configStore 模式）
// 测试目标：纯 Node 类（构造注入路径——不依赖 electron）
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync, existsSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { PlannedFilesStore } from '../../src/main/plannedFilesStore'

let dir: string
let filePath: string

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'nf-planned-'))
  filePath = path.join(dir, 'planned-files.json')
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

describe('PlannedFilesStore（D3——计划清单持久化仓库）', () => {
  it('初始 load：无文件 → 空清单 + 未批准', () => {
    const store = new PlannedFilesStore(filePath)
    expect(store.load()).toEqual({ files: [], approved: false })
  })

  it('add 追加：files 并入 + approved 置 true', () => {
    const store = new PlannedFilesStore(filePath)
    store.add(['/proj/src/app.ts', '/proj/src/utils.ts'])
    const data = store.load()
    expect(data.files).toEqual(['/proj/src/app.ts', '/proj/src/utils.ts'])
    expect(data.approved).toBe(true)
  })

  it('add 幂等去重：重复文件不重复（追加语义——04 §1.3 不变式）', () => {
    const store = new PlannedFilesStore(filePath)
    store.add(['/proj/src/app.ts'])
    store.add(['/proj/src/app.ts', '/proj/src/utils.ts'])
    expect(store.load().files).toEqual(['/proj/src/app.ts', '/proj/src/utils.ts'])
  })

  it('add 空数组：no-op（不置 approved——空清单无意义）', () => {
    const store = new PlannedFilesStore(filePath)
    expect(store.add([]).approved).toBe(false)
    store.add(['/proj/src/app.ts'])
    const after = store.add([])
    expect(after.files).toEqual(['/proj/src/app.ts'])
    expect(after.approved).toBe(true) // 已有批准保持
  })

  it('reset：清空清单 + approved 置 false', () => {
    const store = new PlannedFilesStore(filePath)
    store.add(['/proj/src/app.ts'])
    const data = store.reset()
    expect(data).toEqual({ files: [], approved: false })
  })

  it('持久化往返：add 后新实例 load 恢复（批准事实跨重启——ADR-005 ②）', () => {
    const s1 = new PlannedFilesStore(filePath)
    s1.add(['/proj/src/app.ts'])
    const s2 = new PlannedFilesStore(filePath)
    expect(s2.load()).toEqual({ files: ['/proj/src/app.ts'], approved: true })
  })

  it('reset 后新实例 load 恢复空（任务边界跨重启一致）', () => {
    const s1 = new PlannedFilesStore(filePath)
    s1.add(['/proj/src/app.ts'])
    s1.reset()
    const s2 = new PlannedFilesStore(filePath)
    expect(s2.load()).toEqual({ files: [], approved: false })
  })

  it('损坏 JSON 容错：load → 空清单不抛（configStore 模式）', () => {
    writeFileSync(filePath, '{broken json!!!', 'utf-8')
    const store = new PlannedFilesStore(filePath)
    expect(store.load()).toEqual({ files: [], approved: false })
  })

  it('损坏后 add 可恢复：覆盖损坏文件写入正常数据', () => {
    writeFileSync(filePath, '{broken json!!!', 'utf-8')
    const store = new PlannedFilesStore(filePath)
    store.add(['/proj/src/app.ts'])
    const s2 = new PlannedFilesStore(filePath)
    expect(s2.load()).toEqual({ files: ['/proj/src/app.ts'], approved: true })
  })

  it('相对路径原样保留（路径变换由调用方 trustPath 负责——store 不加工）', () => {
    const store = new PlannedFilesStore(filePath)
    store.add(['src/app.ts', './lib/util.ts'])
    expect(store.load().files).toEqual(['src/app.ts', './lib/util.ts'])
  })

  it('持久化目录不存在自动创建', () => {
    const nested = path.join(dir, 'no', 'such', 'dir', 'planned.json')
    const store = new PlannedFilesStore(nested)
    store.add(['/proj/src/app.ts'])
    expect(existsSync(nested)).toBe(true)
    expect(new PlannedFilesStore(nested).load().files).toEqual(['/proj/src/app.ts'])
  })

  it('落盘内容含完整状态（files + approved——审计可读）', () => {
    const store = new PlannedFilesStore(filePath)
    store.add(['/proj/src/app.ts'])
    const raw = JSON.parse(readFileSync(filePath, 'utf-8')) as {
      files: string[]
      approved: boolean
    }
    expect(raw.files).toEqual(['/proj/src/app.ts'])
    expect(raw.approved).toBe(true)
  })
  // ADR-015：方案确认清单与 approve-files 批准是两件事——委托边界只看 planConfirmed
  it('addPlan：并入清单 + planConfirmed=true，不置 approved（不冒充批量批准）', () => {
    const store = new PlannedFilesStore(filePath)
    const data = store.addPlan(['/proj/src/app.ts'])
    expect(data.files).toEqual(['/proj/src/app.ts'])
    expect(data.approved).toBe(false)
    expect(data.planConfirmed).toBe(true)
    expect(store.loadPlan()).toEqual({
      files: ['/proj/src/app.ts'],
      approved: false,
      planConfirmed: true,
    })
    // 已有 approval 不被 addPlan 改变
    store.add(['/proj/src/app.ts'])
    store.addPlan(['/proj/src/lib.ts'])
    expect(store.loadPlan()).toEqual({
      files: ['/proj/src/app.ts', '/proj/src/lib.ts'],
      approved: true,
      planConfirmed: true,
    })
  })

  it('loadPlan 跨实例恢复 planConfirmed；reset 同时清除 planConfirmed', () => {
    const s1 = new PlannedFilesStore(filePath)
    s1.addPlan(['/proj/src/app.ts'])
    const s2 = new PlannedFilesStore(filePath)
    expect(s2.loadPlan().planConfirmed).toBe(true)
    s2.reset()
    expect(s2.loadPlan()).toEqual({ files: [], approved: false, planConfirmed: false })
    expect(new PlannedFilesStore(filePath).loadPlan().planConfirmed).toBe(false)
  })

  it('reset 写盘失败仍立即撤销进程内授权（不读回旧 approved/planConfirmed）', () => {
    const store = new PlannedFilesStore(filePath)
    store.addPlan(['/proj/src/app.ts'])
    store.add(['/proj/src/app.ts'])
    store.reset()
    // 模拟 reset 落盘失败后磁盘仍是旧批准事实
    writeFileSync(
      filePath,
      JSON.stringify({ files: ['/proj/src/app.ts'], approved: true, planConfirmed: true }),
      'utf-8',
    )
    expect(store.loadPlan()).toEqual({ files: [], approved: false, planConfirmed: false })
  })

  // P3a（ADR-024）：新任务边界的原子同步——一次落盘消灭 reset→addPlan 窗口
  describe('P3a 原子边界（ADR-024）', () => {
    it('resetAndPlan：files 替换（非追加）+ approved 复位 + planConfirmed 置真', () => {
      const store = new PlannedFilesStore(filePath)
      store.add(['/proj/old-task.ts'])
      store.addPlan(['/proj/old-task.ts'])
      const data = store.resetAndPlan(['/proj/new-a.ts', '/proj/new-b.ts'])
      expect(data).toEqual({
        files: ['/proj/new-a.ts', '/proj/new-b.ts'],
        approved: false,
        planConfirmed: true,
      })
      // 上一任务文件绝不混入新任务清单
      expect(store.loadPlan()).toEqual({
        files: ['/proj/new-a.ts', '/proj/new-b.ts'],
        approved: false,
        planConfirmed: true,
      })
      // 跨实例一致（落盘）
      expect(new PlannedFilesStore(filePath).loadPlan()).toEqual({
        files: ['/proj/new-a.ts', '/proj/new-b.ts'],
        approved: false,
        planConfirmed: true,
      })
    })

    it('unconfirmPlan：保留 files 存档，撤销 planConfirmed（approved 不变）', () => {
      const store = new PlannedFilesStore(filePath)
      store.addPlan(['/proj/src/app.ts'])
      const data = store.unconfirmPlan()
      expect(data).toEqual({
        files: ['/proj/src/app.ts'],
        approved: false,
        planConfirmed: false,
      })
      expect(store.loadPlan().planConfirmed).toBe(false)
      // 跨实例一致
      expect(new PlannedFilesStore(filePath).loadPlan().files).toEqual(['/proj/src/app.ts'])
    })

    it('resetAndPlan 写盘失败仍立即生效（进程内 cache 权威）', () => {
      const store = new PlannedFilesStore(filePath)
      store.resetAndPlan(['/proj/new.ts'])
      writeFileSync(
        filePath,
        JSON.stringify({ files: ['/proj/old.ts'], approved: true, planConfirmed: true }),
        'utf-8',
      )
      expect(store.loadPlan()).toEqual({
        files: ['/proj/new.ts'],
        approved: false,
        planConfirmed: true,
      })
    })
  })
})
