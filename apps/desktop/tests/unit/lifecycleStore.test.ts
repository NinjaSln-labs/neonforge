// ADR-027（Flow 8 应用生命周期）：崩溃标记 / 上次项目 / 退出确认判定 / 未决计数。
// 纯类 + 纯判定函数——不触碰 electron app。
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
// 退出决定的每个分支都要有可红的断言（ADR-012）：撤判定 → 对应用例必须转红。
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { LifecycleStore } from '../../src/main/lifecycleStore'
import { shouldInterceptQuit, QuitGuard } from '../../src/main/quitGuard'

const TMP = '/tmp/nf-unit-lifecycle'

describe('LifecycleStore（ADR-027：崩溃标记与上次项目）', () => {
  let file: string
  let existing: Set<string>
  let store: LifecycleStore
  beforeEach(() => {
    rmSync(TMP, { recursive: true, force: true })
    mkdirSync(TMP, { recursive: true })
    file = path.join(TMP, 'lifecycle.json')
    existing = new Set([path.join(TMP, 'proj')])
    mkdirSync(path.join(TMP, 'proj'), { recursive: true })
    store = new LifecycleStore(file, (p) => existing.has(p))
  })
  afterEach(() => rmSync(TMP, { recursive: true, force: true }))

  it('首次运行（无文件）：不判崩溃；beginRun 写 running=true', () => {
    expect(store.crashed()).toBe(false)
    const crashed = store.beginRun()
    expect(crashed).toBe(false)
    expect(JSON.parse(readFileSync(file, 'utf-8'))).toEqual({ running: true, lastRoot: null })
  })

  it('上次 running=true（崩溃/SIGKILL 遗留）→ beginRun 判崩溃；重复调用结果稳定', () => {
    writeFileSync(file, JSON.stringify({ running: true, lastRoot: '/tmp/nf-unit-lifecycle/proj' }))
    expect(store.beginRun()).toBe(true)
    // 幂等：再次 beginRun 不得把「崩溃过」读成「没崩溃」（本进程已写过 running=true）
    expect(store.beginRun()).toBe(true)
    expect(store.crashed()).toBe(true)
  })

  it('正常退出后（running=false）再次启动不判崩溃——正常关闭不自动恢复', () => {
    store.beginRun()
    store.markCleanExit()
    expect(JSON.parse(readFileSync(file, 'utf-8')).running).toBe(false)
    const next = new LifecycleStore(file, (p) => existing.has(p))
    expect(next.beginRun()).toBe(false)
  })

  it('markCleanExit 保留 lastRoot（下次可从启动页手动打开）', () => {
    store.setLastRoot('/tmp/nf-unit-lifecycle/proj')
    store.markCleanExit()
    expect(JSON.parse(readFileSync(file, 'utf-8'))).toEqual({
      running: false,
      lastRoot: '/tmp/nf-unit-lifecycle/proj',
    })
  })

  it('setLastRoot(null)：回到启动页清空；损坏文件回退首次运行（不阻断启动）', () => {
    store.setLastRoot('/tmp/nf-unit-lifecycle/proj')
    store.setLastRoot(null)
    expect(JSON.parse(readFileSync(file, 'utf-8')).lastRoot).toBe(null)
    writeFileSync(file, '{not json')
    expect(store.read()).toEqual({ running: false, lastRoot: null })
    expect(store.crashed()).toBe(false)
  })

  it('status：崩溃 + 目录存在 → 返回 lastRoot；目录已删 → null（回落启动页）', () => {
    writeFileSync(file, JSON.stringify({ running: true, lastRoot: '/tmp/nf-unit-lifecycle/proj' }))
    store.beginRun()
    expect(store.status()).toEqual({ crashed: true, lastRoot: '/tmp/nf-unit-lifecycle/proj' })
    existing.delete('/tmp/nf-unit-lifecycle/proj')
    rmSync(path.join(TMP, 'proj'), { recursive: true, force: true })
    expect(existing.has('/tmp/nf-unit-lifecycle/proj')).toBe(false)
    // 同一实例已定格 crashed=true，但路径可用性每次现查
    expect(store.status()).toEqual({ crashed: true, lastRoot: null })
    expect(existsSync(path.join(TMP, 'proj'))).toBe(false)
  })

  it('status：非崩溃启动 → crashed=false（lastRoot 仍上报，自动恢复门控在调用方）', () => {
    store.beginRun()
    store.setLastRoot('/tmp/nf-unit-lifecycle/proj')
    expect(store.status()).toEqual({ crashed: false, lastRoot: '/tmp/nf-unit-lifecycle/proj' })
  })
})

describe('shouldInterceptQuit（ADR-027：测试环境豁免）', () => {
  it('有未决改动且非测试环境 → 拦截', () => {
    expect(shouldInterceptQuit({ testUserData: false, pendingUnreviewed: 2 })).toBe(true)
  })
  it('无未决改动 → 不拦截（正常关闭不打扰）', () => {
    expect(shouldInterceptQuit({ testUserData: false, pendingUnreviewed: 0 })).toBe(false)
  })
  it('测试 userData → 永不拦截（探针 app.quit() 无人应答会挂死）', () => {
    expect(shouldInterceptQuit({ testUserData: true, pendingUnreviewed: 5 })).toBe(false)
  })
})

describe('QuitGuard（ADR-027：关窗/退出两条路径 + 确认结果）', () => {
  const make = (pending: () => number, testUserData = false) => {
    const calls = { notify: [] as number[], quit: 0, clean: 0 }
    const guard = new QuitGuard({
      pendingUnreviewed: pending,
      testUserData,
      quitApp: () => {
        calls.quit += 1
      },
      markCleanExit: () => {
        calls.clean += 1
      },
    })
    // 通知器由 ipc.ts 注册（推送通道单源在 ipc.ts）——测试里等价接线
    guard.setRendererNotifier((n) => calls.notify.push(n))
    return { guard, calls }
  }
  const event = () => {
    const e = { defaultPrevented: false, preventDefault: () => (e.defaultPrevented = true) }
    return e
  }

  it('before-quit：有未决 → preventDefault + 通知（只通知一次）；无未决 → 放行并记 clean', () => {
    const { guard, calls } = make(() => 2)
    const e1 = event()
    guard.onBeforeQuit(e1)
    expect(e1.defaultPrevented).toBe(true)
    expect(calls.notify).toEqual([2])
    expect(calls.clean).toBe(0)
    // 第二次 before-quit（Electron 可能重入）不重复弹
    guard.onBeforeQuit(event())
    expect(calls.notify).toEqual([2])
    const clean = make(() => 0)
    clean.guard.onBeforeQuit(event())
    expect(clean.calls.clean).toBe(1)
  })

  it('window close：有未决 → preventDefault（窗口不关）；无未决 → 不拦', () => {
    const e = event()
    make(() => 1).guard.onWindowClose(e)
    expect(e.defaultPrevented).toBe(true)
    const e2 = event()
    make(() => 0).guard.onWindowClose(e2)
    expect(e2.defaultPrevented).toBe(false)
  })

  it('confirmQuit(false) → 保持运行（不再拦截下一次询问之间不退出）', () => {
    const { guard, calls } = make(() => 1)
    guard.onBeforeQuit(event())
    guard.confirmQuit(false)
    expect(calls.quit).toBe(0)
    // 取消后再次退出 → 重新询问
    const e = event()
    guard.onBeforeQuit(e)
    expect(e.defaultPrevented).toBe(true)
  })

  it('confirmQuit(true) → 记 clean + 真正退出；放行后 bypass（不再拦截）', () => {
    const { guard, calls } = make(() => 3)
    guard.confirmQuit(true)
    expect(calls.clean).toBe(1)
    expect(calls.quit).toBe(1)
    expect(guard.wouldIntercept()).toBe(false)
  })

  it('测试 userData → 直接放行（无通知）；pendingUnreviewed 抛错按 0（不阻塞退出）', () => {
    const { guard, calls } = make(() => 1, true)
    guard.onBeforeQuit(event())
    expect(calls.notify).toEqual([])
    const broken = make(() => {
      throw new Error('boom')
    })
    const e = event()
    broken.guard.onBeforeQuit(e)
    expect(e.defaultPrevented).toBe(false)
    expect(broken.calls.clean).toBe(1)
  })

  it('wouldIntercept：pending 现取（不缓存）', () => {
    let n = 0
    const { guard } = make(() => n)
    expect(guard.wouldIntercept()).toBe(false)
    n = 2
    expect(guard.wouldIntercept()).toBe(true)
  })
})
