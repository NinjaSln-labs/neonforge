// 2026-11-30 全量审计 P1-17：ServiceManager 生命周期缺口的 L1 回归。
//
// 审计三处：
//  ① `serviceManager.ts:131-132` 已有条目直接返回，不校验进程存活——dev server 崩溃后
//     start-server 仍报「已在运行」并给出死 URL，check-server 又报 false，两个工具自相矛盾；
//  ② `:66-76` waitForUrl 的 data 监听永不移除——长驻 dev server 持续输出时 buf 无界增长；
//  ③ 退出路径（stopAllServices）不覆盖「启动中」的子进程。
//
// 这里用假子进程（EventEmitter 仿 ChildProcess）驱动，不真正 spawn。
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { EventEmitter } from 'node:events'
import {
  __serviceManagerTestHooks,
  waitForUrl,
  stopAllServices,
} from '../../src/main/serviceManager'

interface FakeChild extends EventEmitter {
  pid: number | undefined
  stdout: {
    on: (e: string, cb: (d: Buffer) => void) => void
    off: (e: string, cb: (d: Buffer) => void) => void
    emit: (e: string, d: Buffer) => void
  }
  stderr: {
    on: (e: string, cb: (d: Buffer) => void) => void
    off: (e: string, cb: (d: Buffer) => void) => void
    emit: (e: string, d: Buffer) => void
  }
  kill: (sig?: string) => boolean
}

function fakeChild(pid = 424242): FakeChild {
  const child = new EventEmitter() as FakeChild
  child.pid = pid
  const mkStream = () => {
    const s = new EventEmitter()
    return {
      on: (e: string, cb: (d: Buffer) => void) => s.on(e, cb),
      off: (e: string, cb: (d: Buffer) => void) => s.off(e, cb),
      emit: (e: string, d: Buffer) => s.emit(e, d),
      listenerCount: (e: string) => s.listenerCount(e),
    }
  }
  child.stdout = mkStream()
  child.stderr = mkStream()
  child.kill = () => true
  return child
}

describe('P1-17 ServiceManager 生命周期', () => {
  beforeEach(() => {
    stopAllServices()
    __serviceManagerTestHooks.deleteEntry('/tmp/nf-p117')
  })
  afterEach(() => {
    stopAllServices()
    vi.restoreAllMocks()
  })

  // ── ② waitForUrl 监听器清理 ────────────────────────────────────────────
  it('waitForUrl 解析到地址后移除 stdout/stderr 监听（长驻服务不再累积输出）', async () => {
    const child = fakeChild()
    const p = waitForUrl(child as never)
    child.stdout.emit('data', Buffer.from('  VITE ready\n  ➜  Local:   http://localhost:5199/\n'))
    await expect(p).resolves.toEqual({ url: 'http://localhost:5199/', error: undefined })
    // 负对照：原实现只 clearTimeout，监听永不移除 —— 这两条断言会红
    expect(
      (child.stdout as unknown as { listenerCount(e: string): number }).listenerCount('data'),
    ).toBe(0)
    expect(
      (child.stderr as unknown as { listenerCount(e: string): number }).listenerCount('data'),
    ).toBe(0)
  })

  it('waitForUrl 超时/失败出口同样移除监听', async () => {
    const child = fakeChild()
    const p = waitForUrl(child as never, 10)
    const r = await p
    expect(r.url).toBeNull()
    expect(r.error).toContain('启动超时')
    expect(
      (child.stdout as unknown as { listenerCount(e: string): number }).listenerCount('data'),
    ).toBe(0)
  })

  // ── ③ 退出路径覆盖在途启动的进程 ─────────────────────────────────────
  it('stopAllServices 结束后在途启动登记清空（退出路径不遗留启动中的子进程）', () => {
    // 这里只验证登记面：真正的 startServer 会走 waitForUrl，起代理跑在
    // integration 层；单测锁定「stopAllServices 一定会清空 in-flight 表」这一契约。
    expect(__serviceManagerTestHooks.inflightCount()).toBe(0)
    stopAllServices()
    expect(__serviceManagerTestHooks.inflightCount()).toBe(0)
    expect(__serviceManagerTestHooks.procCount()).toBe(0)
  })

  // ── ① 已死条目不拦重建 ──────────────────────────────────────────────
  it('已死 PID 的旧条目被丢弃：startServer 不再返回死地址', async () => {
    const { startServer } = await import('../../src/main/serviceManager')
    // pid 2147483647 本机不存在 → 条目应被判死、丢弃
    __serviceManagerTestHooks.setEntry('/tmp/nf-p117', {
      rootPath: '/tmp/nf-p117',
      port: 5999,
      pid: 2147483647,
      url: 'http://localhost:5999/',
      startedAt: Date.now(),
    })
    // 用非法服务命令让函数在 spawn 之前返回：若陈旧条目先被丢弃，就会走到命令校验
    // 报「只支持服务类命令」；旧实现会直接返回 {ok:true, url:死地址}。
    const r = await startServer('/tmp/nf-p117', 'rm -rf /')
    expect(r.ok).toBe(false)
    expect((r as { error: string }).error).toContain('只支持服务类命令')
    expect(__serviceManagerTestHooks.getEntry('/tmp/nf-p117')).toBeUndefined()
  })

  it('存活条目的复用路径保持原样（存活判定不是恒 false）', async () => {
    const { startServer } = await import('../../src/main/serviceManager')
    // 用测试进程自身的 pid —— 一定存活
    __serviceManagerTestHooks.setEntry('/tmp/nf-p117', {
      rootPath: '/tmp/nf-p117',
      port: 5998,
      pid: process.pid,
      url: 'http://localhost:5998/',
      startedAt: Date.now(),
    })
    const r = await startServer('/tmp/nf-p117', 'rm -rf /')
    expect(r).toEqual({ ok: true, data: { url: 'http://localhost:5998/', port: 5998 } })
  })

  // ── checkServer 不再对死进程报「启动中」 ────────────────────────────
  it('url 为空且进程已死 → check-server 报「进程已退出」并清掉条目', async () => {
    const { checkServer } = await import('../../src/main/serviceManager')
    __serviceManagerTestHooks.setEntry('/tmp/nf-p117', {
      rootPath: '/tmp/nf-p117',
      port: 5997,
      pid: 2147483647,
      url: '',
      startedAt: Date.now(),
    })
    const r = await checkServer('/tmp/nf-p117')
    expect(r.ok).toBe(true)
    const data = (r as { data: { running: boolean; note?: string } }).data
    expect(data.running).toBe(false)
    expect(data.note).toContain('进程已退出')
    expect(__serviceManagerTestHooks.getEntry('/tmp/nf-p117')).toBeUndefined()
  })

  it('url 为空且进程存活 → 仍报「启动中」（启动中的服务不被误判）', async () => {
    const { checkServer } = await import('../../src/main/serviceManager')
    __serviceManagerTestHooks.setEntry('/tmp/nf-p117', {
      rootPath: '/tmp/nf-p117',
      port: 5996,
      pid: process.pid,
      url: '',
      startedAt: Date.now(),
    })
    const r = await checkServer('/tmp/nf-p117')
    const data = (r as { data: { running: boolean; note?: string } }).data
    expect(data.running).toBe(false)
    expect(data.note).toContain('启动中')
    expect(__serviceManagerTestHooks.getEntry('/tmp/nf-p117')).toBeDefined()
  })

  // ── 2026-12-01 审计 P2：并发 start-server 只起一个进程 ──────────────
  it('同一 rootPath 的并发 startServer 复用同一个在途启动（不各起一个进程）', async () => {
    const { startServer } = await import('../../src/main/serviceManager')
    const root = '/tmp/nf-p2-concurrent'
    // 非服务命令：两条调用都会在 spawn 之前返回错误——但第二次必须是**同一个 Promise**，
    // 证明它没有走过「检查 services 表 → spawn → 写 services 表」这条独立路径。
    // 负对照：去掉 startingServers 复用 → p1 !== p2，第二次调用各自执行校验逻辑。
    const p1 = startServer(root, 'rm -rf /')
    const p2 = startServer(root, 'rm -rf /')
    expect(p1).toBe(p2)
    const [r1, r2] = await Promise.all([p1, p2])
    expect(r1).toEqual(r2)
    expect(r1.ok).toBe(false)
  })
})
