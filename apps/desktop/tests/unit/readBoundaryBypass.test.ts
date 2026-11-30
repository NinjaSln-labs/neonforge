// 2026-11-30 全量审计 P1-16：LSP / search 曾经绕过 read 的沙箱与授权
//
// 三处：
//   1. lsp.resolveLspPath —— `existsSync(p)` 让任意真实存在的绝对路径直接通过，
//      而 LSP 工具 requiresApproval:false → 模型可读 ~/.ssh/config 等内容进上下文，无授权卡；
//      `p.startsWith(rootPath)` 还是字符串前缀（根 /x/app 时 /x/app-evil 判为根内）。
//   2. codeRag 遍历用 statSync（跟随链接）：项目内一个指向根外的目录链接即可把根外文件
//      内容当检索片段返回。
//   3. search 的目录来自调用方 ctx.rootPath，无根时回落 null；调用方传任意目录即全盘读取。
//
// 修复：LSP 有 rootPath 时用路径段边界，根外拒绝；遍历跳过符号链接；search 以当前工作区
// 根为准，无根拒绝。
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { isPathInsideRoot } from '../../src/domain/conversationState'

let root = ''
let outside = ''

beforeEach(() => {
  const base = mkdtempSync(path.join(os.tmpdir(), 'nf-p16-'))
  root = path.join(base, 'proj')
  outside = path.join(base, 'outside')
  mkdirSync(root, { recursive: true })
  mkdirSync(outside, { recursive: true })
  writeFileSync(path.join(root, 'in.ts'), 'export const SECRET_IN_PROJECT = 1\n')
  writeFileSync(path.join(outside, 'secret.ts'), 'export const PRIVATE_KEY_TOKEN = "leak"\n')
})
afterEach(() => {
  rmSync(path.dirname(root), { recursive: true, force: true })
})

describe('P1-16：LSP 路径边界（根外一律拒绝）', () => {
  it('resolveLspPath：根外绝对路径 → 抛错（不进入任何 IO）', async () => {
    const { resolveLspPath } = await import('../../src/main/lsp')
    expect(() => resolveLspPath(path.join(outside, 'secret.ts'), root)).toThrow(/项目内/)
    // 反向：根内路径解析为绝对路径
    expect(resolveLspPath('in.ts', root)).toBe(path.join(root, 'in.ts'))
    expect(resolveLspPath(path.join(root, 'in.ts'), root)).toBe(path.join(root, 'in.ts'))
  })

  it('resolveLspPath：真实存在的前缀兄弟目录不当作根内（/x/proj-evil 拒绝）', async () => {
    const { resolveLspPath } = await import('../../src/main/lsp')
    // 只有**真实存在**的绝对路径才会被当作「真绝对路径」直接使用——
    // 也正因如此，字符串前缀判定（p.startsWith(rootPath)）会把 /x/proj-evil 误放进根内。
    const sibling = root + '-evil'
    mkdirSync(sibling, { recursive: true })
    writeFileSync(path.join(sibling, 'a.ts'), 'export const EVIL = 1\n')
    try {
      expect(() => resolveLspPath(path.join(sibling, 'a.ts'), root)).toThrow(/项目内/)
    } finally {
      rmSync(sibling, { recursive: true, force: true })
    }
  })

  it('路径段边界：/x/proj-evil 不算 /x/proj 之内', () => {
    // 直接验证 isPathInsideRoot（LSP 修复所依赖的判定）——字符串前缀会误判，段边界不会
    const sibling = root + '-evil'
    expect(isPathInsideRoot(path.join(root, 'a.ts'), root)).toBe(true)
    expect(isPathInsideRoot(path.join(sibling, 'a.ts'), root)).toBe(false)
  })
})

describe('P1-16：codeRag 遍历跳过符号链接（不让根外内容进入检索结果）', () => {
  it('项目内指向根外的目录链接 → 不返回其内容', async () => {
    const { codeRag } = await import('../../src/main/codeRag')
    // 根外目录里放一个有独特关键词的文件，再在项目内建一个指向它的目录链接
    writeFileSync(path.join(outside, 'leak.ts'), 'export const UNIQUE_LEAK_KEYWORD = 1\n')
    const link = path.join(root, 'linked-outside')
    try {
      symlinkSync(outside, link, 'dir')
    } catch {
      // 平台不支持 symlink（Windows 无权限）→ 跳过断言（Linux/macOS 正常）
      return
    }
    const r = codeRag.search(root, 'UNIQUE_LEAK_KEYWORD')
    expect(r.hits).toEqual([])
  })

  it('项目内普通文件照常命中（修复不能误伤正常检索）', async () => {
    const { codeRag } = await import('../../src/main/codeRag')
    writeFileSync(path.join(root, 'plain.ts'), 'export const NORMAL_TERM = 1\n')
    const r = codeRag.search(root, 'NORMAL_TERM')
    expect(r.hits.length).toBe(1)
    expect(r.hits[0]?.path).toBe(path.join(root, 'plain.ts'))
    expect(readFileSync(r.hits[0]!.path, 'utf-8')).toContain('NORMAL_TERM')
  })

  it('项目内指向根外文件的文件链接 → 不读取', async () => {
    const { codeRag } = await import('../../src/main/codeRag')
    const link = path.join(root, 'linked-file.ts')
    try {
      symlinkSync(path.join(outside, 'secret.ts'), link, 'file')
    } catch {
      return
    }
    const r = codeRag.search(root, 'PRIVATE_KEY_TOKEN')
    expect(r.hits).toEqual([])
  })
})
