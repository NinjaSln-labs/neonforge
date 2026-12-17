// BC-02 授权票据 args 指纹（V2 / ADR-033）：canonical JSON + djb2 指纹、票据存储（签发/核销/幂等/
// 跨重启/损坏容忍/上限）、IPC schema、timeline 事件注册。
// 端到端流式签发→执行核验在 tests/unit/mainEmitters.test.ts（真实 registerIpc handler）。
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { argsFingerprint, canonicalJson, djb2Hash } from '../../src/domain/approvalTicket'
import {
  ApprovalTicketStore,
  MAX_APPROVAL_TICKETS,
  validateApprovalTickets,
} from '../../src/main/approvalTicketStore'
import { IPC_SCHEMAS, validateIpc } from '../../src/main/ipcSchema'
import { TIMELINE_EVENT_SPECS, validateTimelineEvent } from '../../src/domain/timeline'

const DIR = '/tmp/nf-approval-tickets'
const FILE = `${DIR}/approval-tickets.json`

describe('canonicalJson（键序无关的确定性序列化）', () => {
  it('对象键升序；嵌套对象递归排序；数组保序', () => {
    expect(canonicalJson({ b: 1, a: 2 })).toBe('{"a":2,"b":1}')
    expect(canonicalJson({ z: { y: 1, x: [3, { b: 1, a: 2 }] }, a: true })).toBe(
      '{"a":true,"z":{"x":[3,{"a":2,"b":1}],"y":1}}',
    )
  })

  it('与键序无关：同内容不同键序 → 同串', () => {
    const a = { path: '/x', content: 'hi', nested: { b: 2, a: 1 } }
    const b = { nested: { a: 1, b: 2 }, content: 'hi', path: '/x' }
    expect(canonicalJson(a)).toBe(canonicalJson(b))
  })

  it('对象 undefined 字段省略；数组 undefined → null（与 JSON.stringify 同语义）；空对象', () => {
    expect(canonicalJson({ a: 1, u: undefined })).toBe('{"a":1}')
    expect(canonicalJson([1, undefined, 2])).toBe('[1,null,2]')
    expect(canonicalJson({})).toBe('{}')
    expect(canonicalJson(null)).toBe('null')
  })
})

describe('djb2Hash / argsFingerprint', () => {
  it('djb2 已知向量（空串 = 5381；"a"）', () => {
    expect(djb2Hash('')).toBe(5381)
    // djb2("a") = 5381*33 + 97 = 177670
    expect(djb2Hash('a')).toBe(177670)
  })

  it('args 键序无关 → 同指纹；参数/工具名不同 → 不同指纹；格式 <hex>_<len hex>', () => {
    const f1 = argsFingerprint('write', { path: '/a', content: 'x' })
    const f2 = argsFingerprint('write', { content: 'x', path: '/a' })
    expect(f1).toBe(f2)
    expect(f1).toMatch(/^[0-9a-f]+_[0-9a-f]+$/)
    expect(argsFingerprint('write', { path: '/a', content: 'y' })).not.toBe(f1)
    expect(argsFingerprint('edit', { path: '/a', content: 'x' })).not.toBe(f1)
    expect(argsFingerprint('bash', { command: 'echo hi' })).not.toBe(
      argsFingerprint('bash', { command: 'echo hi ' }),
    )
  })
})

describe('ApprovalTicketStore（签发/核销/幂等/持久化/损坏容忍/上限）', () => {
  beforeEach(() => {
    rmSync(DIR, { recursive: true, force: true })
    mkdirSync(DIR, { recursive: true })
  })
  afterEach(() => rmSync(DIR, { recursive: true, force: true }))

  it('签发后同 (sessionId, name, args) 核销一次成功；单次票据第二次核销失败', () => {
    const store = new ApprovalTicketStore(FILE)
    const { fingerprint } = store.issue({ sessionId: 's1', name: 'bash', args: { command: 'ls' } })
    expect(fingerprint).toBe(argsFingerprint('bash', { command: 'ls' }))
    expect(store.consume({ sessionId: 's1', name: 'bash', args: { command: 'ls' } })).toBe(true)
    expect(store.consume({ sessionId: 's1', name: 'bash', args: { command: 'ls' } })).toBe(false)
    expect(store.size()).toBe(0)
  })

  it('同键重复签发 → 计数累加，可核销多次', () => {
    const store = new ApprovalTicketStore(FILE)
    store.issue({ sessionId: 's1', name: 'bash', args: { command: 'ls' } })
    store.issue({ sessionId: 's1', name: 'bash', args: { command: 'ls' } })
    expect(store.size()).toBe(1)
    expect(store.consume({ sessionId: 's1', name: 'bash', args: { command: 'ls' } })).toBe(true)
    expect(store.consume({ sessionId: 's1', name: 'bash', args: { command: 'ls' } })).toBe(true)
    expect(store.consume({ sessionId: 's1', name: 'bash', args: { command: 'ls' } })).toBe(false)
  })

  it('参数被替换（批 A 跑 B）→ 核销失败，且不消费原票据', () => {
    const store = new ApprovalTicketStore(FILE)
    store.issue({ sessionId: 's1', name: 'bash', args: { command: 'echo A' } })
    expect(store.consume({ sessionId: 's1', name: 'bash', args: { command: 'echo B' } })).toBe(
      false,
    )
    expect(store.consume({ sessionId: 's1', name: 'bash', args: { command: 'echo A' } })).toBe(true)
  })

  it('sessionId / 工具名 不同 → 不匹配（票据按会话与工具隔离）', () => {
    const store = new ApprovalTicketStore(FILE)
    store.issue({ sessionId: 's1', name: 'write', args: { path: '/a', content: 'x' } })
    expect(
      store.consume({ sessionId: 's2', name: 'write', args: { path: '/a', content: 'x' } }),
    ).toBe(false)
    expect(
      store.consume({ sessionId: 's1', name: 'edit', args: { path: '/a', content: 'x' } }),
    ).toBe(false)
    expect(
      store.consume({ sessionId: 's1', name: 'write', args: { path: '/a', content: 'x' } }),
    ).toBe(true)
  })

  it('sessionId 省略 与 null 视为同一（同一默认会话）；与具名会话不串', () => {
    const store = new ApprovalTicketStore(FILE)
    store.issue({ name: 'bash', args: { command: 'ls' } })
    expect(store.consume({ sessionId: null, name: 'bash', args: { command: 'ls' } })).toBe(true)
    store.issue({ sessionId: 's1', name: 'bash', args: { command: 'ls' } })
    expect(store.consume({ name: 'bash', args: { command: 'ls' } })).toBe(false)
    expect(store.consume({ sessionId: 's1', name: 'bash', args: { command: 'ls' } })).toBe(true)
  })

  it('持久化：新实例可读到（跨重启——恢复的待授权卡仍可批准）；文件为 0600', () => {
    const a = new ApprovalTicketStore(FILE)
    a.issue({ sessionId: 's1', name: 'bash', args: { command: 'ls' } })
    const b = new ApprovalTicketStore(FILE)
    expect(b.consume({ sessionId: 's1', name: 'bash', args: { command: 'ls' } })).toBe(true)
    const raw = JSON.parse(readFileSync(FILE, 'utf-8')) as { version?: number; tickets?: unknown[] }
    expect(raw.version).toBe(1)
    expect(raw.tickets).toEqual([])
  })

  it('损坏文件 → 空（fail-closed：核销失败），随后可重新签发并落盘', () => {
    writeFileSync(FILE, '{ broken', 'utf-8')
    const store = new ApprovalTicketStore(FILE)
    expect(store.consume({ sessionId: 's1', name: 'bash', args: { command: 'ls' } })).toBe(false)
    store.issue({ sessionId: 's1', name: 'bash', args: { command: 'ls' } })
    expect(store.consume({ sessionId: 's1', name: 'bash', args: { command: 'ls' } })).toBe(true)
  })

  // 205 次 issue = 205 次同步原子写；Mac 全量 L1 并发下可能超过默认 5s（2026-12-17 实测 timeout），
  // 与进程类重测试同口径给 30s。
  it('超过上限丢弃最旧条目（防未消费票据无限膨胀）', () => {
    const store = new ApprovalTicketStore(FILE)
    for (let i = 0; i < MAX_APPROVAL_TICKETS + 5; i++) {
      store.issue({ sessionId: 's1', name: 'read', args: { path: `/f${i}` } })
    }
    expect(store.size()).toBe(MAX_APPROVAL_TICKETS)
    expect(store.consume({ sessionId: 's1', name: 'read', args: { path: '/f0' } })).toBe(false)
    expect(
      store.consume({
        sessionId: 's1',
        name: 'read',
        args: { path: `/f${MAX_APPROVAL_TICKETS + 4}` },
      }),
    ).toBe(true)
  }, 30000)

  it('validateApprovalTickets：过滤非数组/缺字段/非法计数', () => {
    expect(validateApprovalTickets(null)).toEqual([])
    expect(validateApprovalTickets({ tickets: 'x' })).toEqual([])
    const ok = { sessionId: 's1', name: 'bash', fingerprint: 'abc_1', count: 2, at: 't' }
    expect(
      validateApprovalTickets({
        tickets: [
          ok,
          { ...ok, name: '' },
          { ...ok, fingerprint: '' },
          { ...ok, count: 0 },
          { ...ok, count: '2' },
          { ...ok, sessionId: '' },
        ],
      }),
    ).toEqual([ok, { ...ok, sessionId: null }])
  })
})

describe('IPC schema / timeline 注册（ADR-033）', () => {
  it('approvalTicketRequest：必填 name + args 必须为对象 + 可选 sessionId', () => {
    expect(
      validateIpc(
        { name: 'bash', args: { command: 'ls' }, sessionId: 's1' },
        IPC_SCHEMAS.approvalTicketRequest,
      ),
    ).toEqual({ ok: true })
    expect(validateIpc({ args: {} }, IPC_SCHEMAS.approvalTicketRequest).ok).toBe(false)
    expect(validateIpc({ name: '', args: {} }, IPC_SCHEMAS.approvalTicketRequest).ok).toBe(false)
    expect(validateIpc({ name: 'bash', args: 'nope' }, IPC_SCHEMAS.approvalTicketRequest).ok).toBe(
      false,
    )
  })

  it('security.approval_ticket_denied 已登记（main 专属）且 detailKeys 契约生效', () => {
    expect(TIMELINE_EVENT_SPECS['security.approval_ticket_denied']).toMatchObject({
      domain: 'security',
      role: 'system',
      detailKeys: ['name', 'fingerprint', 'reason'],
      emitter: 'main',
    })
    expect(
      validateTimelineEvent('security.approval_ticket_denied', {
        name: 'bash',
        fingerprint: 'abc_1',
        reason: 'no-matching-approval-ticket',
      }),
    ).toEqual([])
    expect(
      validateTimelineEvent('security.approval_ticket_denied', { name: 'bash' }).length,
    ).toBeGreaterThan(0)
  })
})
