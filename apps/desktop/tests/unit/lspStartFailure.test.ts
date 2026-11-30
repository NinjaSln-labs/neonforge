// 2026-11-30 全量审计 P1-17：LSP 初始化失败必须**杀掉刚 spawn 的进程**。
//
// 审计原文（`lsp.ts:209-227`）：connect() 里 `conn.start()` 失败时异常直接上抛，
// `this.proc` 仍指向一个活着的 typescript-language-server——connect 失败后 conn 被丢弃，
// 没有任何人回收该进程。每打开一次项目失败一次，就泄漏一个语言服务器进程。
//
// 本用例用假 spawn 驱动：服务器对 initialize 直接回错误 → 断言 fake child 被 kill，
// 且 lsp.isRunning 语义（此处通过再次 connect 不抛「已在运行」间接体现）恢复干净。
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { EventEmitter } from 'node:events'

const kills: number[] = []
let spawned = 0

vi.mock('node:child_process', async () => {
  const { EventEmitter: EE } = await import('node:events')
  const spawn = vi.fn(() => {
    const idx = ++spawned
    const child = new EE() as EventEmitter & Record<string, unknown>
    const stdout = new EE()
    ;(stdout as unknown as { setEncoding: () => void }).setEncoding = () => {}
    const stderr = new EE()
    const proc = Object.assign(child, {
      pid: 900000 + idx,
      stdout,
      stderr,
      stdin: {
        writable: true,
        write: (frame: string) => {
          // 对 initialize（id:1）回 JSON-RPC 错误 → request() 立即 reject
          if (frame.includes('"method":"initialize"')) {
            const body = JSON.stringify({
              jsonrpc: '2.0',
              id: 1,
              error: { message: 'initialize boom' },
            })
            setImmediate(() =>
              stdout.emit('data', `Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`),
            )
          }
          return true
        },
      },
      kill: (_sig?: string) => {
        kills.push(proc.pid as number)
        return true
      },
    })
    return proc
  })
  return { spawn }
})

const { LspService } = await import('../../src/main/lsp')

describe('P1-17 LSP 初始化失败清理', () => {
  beforeEach(() => {
    kills.length = 0
    spawned = 0
  })

  it('initialize 返回错误 → 已 spawn 的语言服务器被 kill 且引用清空', async () => {
    const svc = new LspService()
    await expect(svc.connect('/tmp/nf-p117-lsp')).rejects.toThrow(/initialize boom/)
    // 负对照：去掉 initialize 的 catch→stop()，kills 为空 → 本断言红
    expect(kills).toHaveLength(1)
    expect(spawned).toBe(1)
    // 引用清空：disconnect 后再 connect 不应命中旧对象；isRunning 由 requireConn 体现
    await expect(svc.connect('/tmp/nf-p117-lsp')).rejects.toThrow(/initialize boom/)
    expect(kills).toHaveLength(2) // 第二次失败同样回收
  })
})
