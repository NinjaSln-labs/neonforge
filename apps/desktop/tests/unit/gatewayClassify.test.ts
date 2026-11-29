import { describe, it, expect } from 'vitest'
import {
  GatewayHttpError,
  classifyGatewayError,
  isTransientStreamError,
} from '../../src/main/gateway'

// 2026-08-07 T1 根因补强（用户质疑「只是替换成正则匹配吗」——正则文本重建是打地鼠）：
// 根因 = gateway 层已有 res.status（结构化）但 throw 成文本 gateway: http-500 → ipc 文本 → renderer 正则抠
// 修复 = GatewayHttpError 携带 status 透传 → ipc 层 classifyGatewayError 返回结构化 errorType → renderer 读字段（文本仅兜底）

describe('GatewayHttpError（结构化状态码透传）', () => {
  it('携带 status 属性 + 文本 message 兼容（gateway: http-<status>）', () => {
    const e = new GatewayHttpError(500)
    expect(e.status).toBe(500)
    expect(e.message).toBe('gateway: http-500')
    expect(e).toBeInstanceOf(Error)
  })
})

describe('classifyGatewayError（ipc 层分类——renderer 不再正则解析文本）', () => {
  it('401 → key-invalid', () => {
    expect(classifyGatewayError(new GatewayHttpError(401))).toBe('key-invalid')
  })

  it('5xx（500/502/503）→ service', () => {
    expect(classifyGatewayError(new GatewayHttpError(500))).toBe('service')
    expect(classifyGatewayError(new GatewayHttpError(502))).toBe('service')
    expect(classifyGatewayError(new GatewayHttpError(503))).toBe('service')
  })

  it('429 限流 → service（稍后再试）', () => {
    expect(classifyGatewayError(new GatewayHttpError(429))).toBe('service')
  })

  it('gateway 层错误（gateway: no-body）→ service', () => {
    expect(classifyGatewayError(new Error('gateway: no-body'))).toBe('service')
  })

  it('AbortSignal 超时（DOMException TimeoutError）→ service', () => {
    expect(
      classifyGatewayError(
        new DOMException('The operation was aborted due to timeout', 'TimeoutError'),
      ),
    ).toBe('service')
  })

  it('fetch 网络错误（TypeError）→ service', () => {
    expect(classifyGatewayError(new TypeError('fetch failed'))).toBe('service')
  })

  it('其他未知错误 → unknown', () => {
    expect(classifyGatewayError(new Error('something else entirely'))).toBe('unknown')
  })
})

// 2026-11-29 审计修复（P1-3-15）：429 限流原本不重试——直接当服务故障抛给用户。
// 限流恰恰是最该退避重试的一种：服务是好的，只是请求太快。
describe('isTransientStreamError（可重试判定——P1-3-15）', () => {
  it('429 限流 → 可重试（原实现只认 >=500 与 400）', () => {
    expect(isTransientStreamError(new GatewayHttpError(429))).toBe(true)
  })

  it('5xx 仍可重试（回归）', () => {
    expect(isTransientStreamError(new GatewayHttpError(500))).toBe(true)
    expect(isTransientStreamError(new GatewayHttpError(503))).toBe(true)
  })

  it('400 仍是单次重试（回归——不是无限重试）', () => {
    expect(isTransientStreamError(new GatewayHttpError(400))).toBe(true)
  })

  it('401 不可重试（key 无效重试无意义）', () => {
    expect(isTransientStreamError(new GatewayHttpError(401))).toBe(false)
    expect(isTransientStreamError(new GatewayHttpError(403))).toBe(false)
    expect(isTransientStreamError(new GatewayHttpError(404))).toBe(false)
  })

  it('超时 / 网络错误可重试（回归）', () => {
    expect(
      isTransientStreamError(new DOMException('The operation was aborted', 'TimeoutError')),
    ).toBe(true)
    expect(isTransientStreamError(new TypeError('fetch failed'))).toBe(true)
  })
})
