// 2026-11-29 审计修复（P1-3-5）：日志与导出脱敏。
// 规格（configuration-secrets「日志与导出脱敏」）：密钥字段被省略或掩码、鉴权信息不落盘。
// 修复前全库 `redact` 零命中——实测把密钥贴进对话会原样落盘。
//
// 注意：夹具全部**程序化生成**，不入库任何形似真实凭据的字面量。
import { describe, it, expect } from 'vitest'
import { REDACTED, redactDetail, redactText, redactValue } from '../../src/domain/redaction'

/** 生成确定性的伪随机串（同样的 seed → 同样的输出，断言可复现）。 */
function fake(seed: number, n: number, alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789'): string {
  let x = seed >>> 0
  let out = ''
  for (let i = 0; i < n; i += 1) {
    x = (x * 1664525 + 1013904223) >>> 0
    out += alphabet[x % alphabet.length]
  }
  return out
}

const FIXTURES = {
  sk: () => `sk-${fake(1, 28)}`,
  anthropic: () => `sk-ant-api03-${fake(2, 30)}`,
  google: () =>
    `AIza${fake(3, 33, 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-')}`,
  github: () => `ghp_${fake(4, 36)}`,
  aws: () => `AKIA${fake(5, 16, 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789')}`,
  jwt: () => {
    const b64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-'
    return `eyJ${fake(6, 20, b64)}.${fake(7, 20, b64)}.${fake(8, 20, b64)}`
  },
} as const

describe('redactText：已知密钥形态', () => {
  for (const [label, make] of Object.entries(FIXTURES)) {
    it(`${label} → 掩码（周边文本保留）`, () => {
      const secret = make()
      const out = redactText(`前缀 ${secret} 后缀`)
      expect(out).not.toContain(secret)
      expect(out).toContain(REDACTED)
      expect(out).toContain('前缀')
      expect(out).toContain('后缀') // 便于排障：留下上下文，只掩凭据
    })

    it(`${label} → 掩码不保留任何原文字符`, () => {
      const secret = make()
      expect(redactText(secret)).toBe(REDACTED)
    })
  }
})

describe('redactText：鉴权头与赋值', () => {
  it('Authorization: Bearer <key> → 值被掩', () => {
    const token = fake(11, 24)
    expect(redactText(`Authorization: Bearer ${token}`)).not.toContain(token)
  })

  it('x-api-key（连字符键名）→ 值被掩', () => {
    const key = fake(12, 22)
    const out = redactText(`curl -H "x-api-key: ${key}" http://x`)
    expect(out).not.toContain(key)
    expect(out).toContain('x-api-key')
  })

  it('敏感键名赋值 → 值被掩（同一条命令里多段赋值）', () => {
    const pw = fake(13, 10)
    const out = redactText(`DEBUG=true PASSWORD=${pw} npm start`)
    expect(out).not.toContain(pw)
    expect(out).toContain('DEBUG=true') // 非敏感键原样
  })

  it('带引号的赋值 → 值被掩，引号结构保留', () => {
    const secret = FIXTURES.sk()
    const out = redactText(`export OPENAI_API_KEY="${secret}"`)
    expect(out).toContain('OPENAI_API_KEY="')
    expect(out).not.toContain(secret)
  })

  it('裸随机串 Bearer（不匹配任何前缀形态）也被掩', () => {
    const token = fake(14, 20, 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789')
    expect(redactText(`Bearer ${token}`)).not.toContain(token)
  })
})

describe('redactText：不误伤正常内容', () => {
  const keep = [
    'npm run build && ls -la /tmp',
    'git commit -m "fix: sk-issue in parser"', // sk- 后不足最小随机串长度
    'README.md',
    'npx vitest run tests/unit/redaction.test.ts',
    'DEBUG=true npm start',
  ]
  for (const s of keep) {
    it(`原样保留：${s.slice(0, 40)}`, () => {
      expect(redactText(s)).toBe(s)
    })
  }

  it('空串/纯空白原样', () => {
    expect(redactText('')).toBe('')
    expect(redactText('   ')).toBe('   ')
  })
})

describe('redactValue / redactDetail：递归', () => {
  it('嵌套 headers 里的鉴权信息被掩（否则 {headers:{Authorization}} 漏网）', () => {
    const token = fake(15, 24)
    const out = redactDetail({
      headers: { Authorization: `Bearer ${token}` },
      cmd: 'echo ok',
    }) as { headers: { Authorization: string }; cmd: string }
    expect(out.headers.Authorization).not.toContain(token)
    expect(out.cmd).toBe('echo ok')
  })

  it('数组与深层嵌套', () => {
    const secret = FIXTURES.sk()
    const out = redactValue({ list: [{ k: secret }] }) as { list: Array<{ k: string }> }
    expect(out.list[0]?.k).toBe(REDACTED)
  })

  it('非字符串叶子原样（数字/布尔/null 不被字符串化）', () => {
    expect(redactValue({ n: 42, b: false, z: null })).toEqual({ n: 42, b: false, z: null })
  })

  it('undefined detail → 空对象（调用方不必判空）', () => {
    expect(redactDetail(undefined)).toEqual({})
  })
})
