// 2026-12-01 全量审计 P2：JSON 落盘原子性（tmp+fsync+rename）。
//
// 审计原文（configStore.ts 4 处 `writeFileSync(configPath(), ...)`）：非原子写中途失败
// 会把目标文件截断成半个 JSON；而 ConfigStore.reload / getApiKey 对解析失败一律
// **静默回退空配置**——一次断电就悄悄清空用户的 API Key 与全部设置，没有任何恢复入口。
// 本用例让写入各阶段抛错，断言目标文件始终保留上一版完整内容、临时文件不残留。
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdirSync, readFileSync, rmSync, readdirSync } from 'node:fs'
import path from 'node:path'

const TMP = '/tmp/nf-unit-json-file'

// 可控故障注入：只有 renameSync 受开关控制，其余 fs 调用走真实实现
const failRename = vi.hoisted(() => ({ value: false }))

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>()
  return {
    ...actual,
    renameSync: (...args: Parameters<typeof actual.renameSync>) => {
      if (failRename.value) throw new Error('synthetic rename failure')
      return actual.renameSync(...args)
    },
  }
})

vi.mock('electron', () => ({
  app: { getPath: () => TMP },
}))

import { writeJsonAtomic } from '../../src/main/jsonFile'

function listTmpLeftovers(dir: string): string[] {
  return readdirSync(dir).filter((n) => n.includes('.tmp-'))
}

describe('P2：JSON 原子写', () => {
  const file = path.join(TMP, 'config', 'store.json')
  beforeEach(() => {
    failRename.value = false
    rmSync(TMP, { recursive: true, force: true })
    mkdirSync(path.dirname(file), { recursive: true })
  })
  afterEach(() => {
    rmSync(TMP, { recursive: true, force: true })
  })

  it('写成功后内容完整，不留临时文件', () => {
    writeJsonAtomic(file, { hello: 'world' })
    expect(JSON.parse(readFileSync(file, 'utf-8'))).toEqual({ hello: 'world' })
    expect(listTmpLeftovers(path.dirname(file))).toEqual([])
  })

  it('序列化阶段抛错（循环引用）→ 目标文件保持上一版，临时文件被清理', () => {
    writeJsonAtomic(file, { version: 1 })
    const circular: Record<string, unknown> = {}
    circular.self = circular
    // 负对照：把实现换回 writeFileSync(file, JSON.stringify(...)) 时，JSON.stringify
    // 在打开文件前就抛，目标文件其实也安全——所以本条的负对照要看下面 rename 那条。
    expect(() => writeJsonAtomic(file, circular)).toThrow()
    expect(JSON.parse(readFileSync(file, 'utf-8'))).toEqual({ version: 1 })
    expect(listTmpLeftovers(path.dirname(file))).toEqual([])
  })

  it('rename 失败 → 目标文件保持上一版，临时文件被清理', () => {
    writeJsonAtomic(file, { version: 1 })
    failRename.value = true
    // 负对照：实现换回 writeFileSync(file,...) 时不存在 rename 这一步——故障注入
    // 不生效、目标被直接覆盖为 version:2 → 下面的 `toEqual({version:1})` 红。
    expect(() => writeJsonAtomic(file, { version: 2 })).toThrow('synthetic rename failure')
    failRename.value = false
    expect(JSON.parse(readFileSync(file, 'utf-8'))).toEqual({ version: 1 })
    expect(listTmpLeftovers(path.dirname(file))).toEqual([])
  })

  it('新文件首次写入也走同一路径', () => {
    const fresh = path.join(TMP, 'config', 'fresh.json')
    writeJsonAtomic(fresh, [1, 2, 3])
    expect(JSON.parse(readFileSync(fresh, 'utf-8'))).toEqual([1, 2, 3])
  })
})
