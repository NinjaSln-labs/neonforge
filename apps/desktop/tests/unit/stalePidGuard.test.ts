// 2026-11-30 全量审计 P1-15：陈旧 PID 记录 + 进程组 SIGKILL = 误杀用户进程
//
// `neonforge-subprocs.jsonl` 记录 bash 起的进程 pid；正常结束时**刻意不删**（要覆盖 `&` 后台进程）。
// `killAllSubprocesses` 读文件逐个 `kill(-pid, SIGKILL)`。pid 会被 OS 复用：
// 上一轮那个 `npm run dev`（pid 12345）早已退出，用户的编辑器拿到 12345 →
// 下次启动清理时向无关进程组发 SIGKILL。注释写着「不会误杀用户进程」，但记录从无身份校验。
//
// 修法：记录 {pid, startedAt, cmd}，清理前重新读取该 pid 的启动时刻做身份比对；
// 不一致 = 不是我们起的那个进程 → 跳过。拿不到启动时刻的进程不记录（宁可留孤儿，不误杀）。
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const UD = '/tmp/nf-p15-userdata'

const handlers = new Map<string, unknown>()
vi.mock('electron', () => ({
  app: { getPath: (n: string) => (n === 'userData' ? UD : path.join(UD, n)) },
  shell: { openExternal: async () => {} },
  ipcMain: { handle: (c: string, fn: unknown) => handlers.set(c, fn) },
  BrowserWindow: { getFocusedWindow: () => null, fromWebContents: () => null },
  dialog: { showOpenDialog: async () => ({ canceled: true, filePaths: [] }) },
  Menu: { setApplicationMenu: () => {} },
  safeStorage: {
    isEncryptionAvailable: () => false,
    encryptString: () => Buffer.from(''),
    decryptString: () => '',
  },
}))

const subprocFile = () => path.join(UD, 'neonforge-subprocs.jsonl')

describe('P1-15：killAllSubprocesses 用启动时刻核对进程身份', () => {
  beforeEach(async () => {
    rmSync(UD, { recursive: true, force: true })
    mkdirSync(UD, { recursive: true })
    const { initTools } = await import('../../src/main/tools')
    initTools()
  })
  afterEach(() => {
    rmSync(UD, { recursive: true, force: true })
  })

  it('记录里的 pid 已被复用（启动时刻不同）→ 不发信号', async () => {
    const { killAllSubprocesses } = await import('../../src/main/tools')
    // 用一个真实存在、但启动时刻刻意写错的 pid。这里必须避开当前进程（process.pid）与它的
    // 进程组——负对照会真的走到 kill(-pid)，若 pid 是测试 worker 自己会直接杀掉 worker，
    // 那样「测试失败」就变成了「测试崩溃」，无法区分断言失败与副作用。
    // 选一个存在的、且与本次测试无关的 pid：用 1（init/PID 1，永远存在）。
    // 记录写成「不属于我们的进程」——修复前会向 -1 发信号（kill(-1) 是「所有进程」，
    // 权限模型下会被内核限制为调用者的进程，但仍不应发生）。
    writeFileSync(
      subprocFile(),
      JSON.stringify({ pid: 1, startedAt: 'proc:definitely-not-matching', cmd: 'npm run dev' }) +
        '\n',
    )
    const killSpy = vi.spyOn(process, 'kill').mockImplementation(() => true)
    try {
      killAllSubprocesses()
      // 关键断言：没有向这个 pid（以及它的进程组）发任何信号
      const signalled = killSpy.mock.calls.filter((c) => c[0] === 1 || c[0] === -1)
      expect(signalled).toEqual([])
    } finally {
      killSpy.mockRestore()
    }
    // 记录文件被清空（无论是否杀过，清理后不留条目）
    expect(readFileSync(subprocFile(), 'utf-8')).toBe('')
  })

  it('旧格式（裸 pid 行，无身份信息）→ 一律不可信，不发信号', async () => {
    const { killAllSubprocesses } = await import('../../src/main/tools')
    writeFileSync(subprocFile(), `${process.pid}\n12345\n`)
    const killSpy = vi.spyOn(process, 'kill')
    try {
      killAllSubprocesses()
      expect(killSpy).not.toHaveBeenCalled()
    } finally {
      killSpy.mockRestore()
    }
  })

  it('损坏行 / 空行 → 跳过，不影响后续记录处理', async () => {
    const { killAllSubprocesses } = await import('../../src/main/tools')
    writeFileSync(subprocFile(), `\nnot-json\n{"pid":"nan"}\n`)
    const killSpy = vi.spyOn(process, 'kill')
    try {
      expect(() => killAllSubprocesses()).not.toThrow()
      expect(killSpy).not.toHaveBeenCalled()
    } finally {
      killSpy.mockRestore()
    }
  })

  it('身份一致才杀：一个真实存活的子进程会被清理（防止修复把正常清理也关掉）', async () => {
    const { spawn } = await import('node:child_process')
    // 起一个长睡进程，让 recordPid 的启动时刻采集与清理时的核对走真实路径
    const child = spawn('sleep', ['30'], { detached: true, stdio: 'ignore' })
    const pid = child.pid
    expect(pid).toBeGreaterThan(0)
    // 等 pid 真正可被 /proc 读到
    await new Promise((r) => setTimeout(r, 150))
    const { killAllSubprocesses } = await import('../../src/main/tools')
    // 直接构造与真实启动时刻一致的记录（recordPid 从 bash 工具内部调用，这里只验证核对逻辑）
    const { execSync } = await import('node:child_process')
    let stamp: string
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf-8')
      const after = stat.slice(stat.lastIndexOf(')') + 2).split(' ')
      stamp = `proc:${after[19]}`
    } catch {
      // 非 Linux：跳过（CI 在 Linux 跑）
      try {
        child.kill('SIGKILL')
      } catch {
        /* ignore */
      }
      return
    }
    writeFileSync(subprocFile(), JSON.stringify({ pid, startedAt: stamp, cmd: 'sleep 30' }) + '\n')
    killAllSubprocesses()
    // 进程应已被杀（等待回收）
    await new Promise((r) => setTimeout(r, 200))
    let alive = true
    try {
      execSync(`kill -0 ${pid}`, { stdio: 'ignore' })
    } catch {
      alive = false
    }
    expect(alive).toBe(false)
  })
})

void existsSync
