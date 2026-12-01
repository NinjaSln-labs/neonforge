// 落盘耐久性小工具（2026-11-29 审计第 4 节：5 份 syncDirBestEffort / 2 份 safeName 的去重落点）
// 这些函数刻意「尽力而为」——测试重点不是让 fsync 失败，而是锁定**不该抛**与**清洗语义**。
//
// 2026-12-01：appendLineDurable / writeAllText 从 timelineOutbox 与 stateTransaction 两处
// 重复实现收敛到本模块。原 timelineOutbox 版本直接用单次 writeSync —— 短写会把**半条 JSON**
// 落盘，下次按行 JSON.parse 失败即丢事件。这里锁定收敛后的行为（含多字节/大行完整性）。
import {
  closeSync,
  mkdirSync,
  openSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  appendLineDurable,
  safeFileName,
  syncDirBestEffort,
  writeAllText,
} from '../../src/main/fsDurability'

const TMP = '/tmp/nf-unit-fsdurability'

describe('fsDurability', () => {
  describe('syncDirBestEffort', () => {
    beforeEach(() => {
      rmSync(TMP, { recursive: true, force: true })
      mkdirSync(TMP, { recursive: true })
    })
    afterEach(() => rmSync(TMP, { recursive: true, force: true }))

    it('存在的目录：静默完成（不返回、不抛）', () => {
      writeFileSync(path.join(TMP, 'a.txt'), 'x')
      expect(() => syncDirBestEffort(TMP)).not.toThrow()
      expect(syncDirBestEffort(TMP)).toBeUndefined()
    })

    it('不存在的目录：吞掉错误（调用方不以它判定成败）', () => {
      expect(() => syncDirBestEffort(path.join(TMP, 'nope', 'deeper'))).not.toThrow()
    })

    it('路径是文件而非目录：同样吞掉错误', () => {
      const f = path.join(TMP, 'file.txt')
      writeFileSync(f, 'x')
      expect(() => syncDirBestEffort(f)).not.toThrow()
    })
  })

  describe('safeFileName', () => {
    it('UUID 原样保留', () => {
      expect(safeFileName('5f2a1c34-9b7e-4d21-8a55-0c1de2b3a4f6')).toBe(
        '5f2a1c34-9b7e-4d21-8a55-0c1de2b3a4f6',
      )
    })

    it('路径分隔符与点号被逐字符替换为下划线（防路径注入）', () => {
      expect(safeFileName('../../etc/passwd')).toBe('______etc_passwd')
      expect(safeFileName('a/b\\c')).toBe('a_b_c')
    })

    it('下划线与连字符保留；Unicode/空格被替换', () => {
      expect(safeFileName('a_b-c')).toBe('a_b-c')
      // 「中文 会话」= 5 个字符（4 个汉字 + 1 个空格）→ 5 个下划线
      expect(safeFileName('中文 会话')).toBe('_____')
    })

    it('不做大小写归一（调用方依赖原样）', () => {
      expect(safeFileName('AbC')).toBe('AbC')
    })
  })

  // 2026-12-01：收敛后的持久化写入（两处原实现去重）。
  //
  // 关于短写防护：`writeSync` 的短写只在 ENOSPC、超大单行或特定文件系统上出现，
  // **无法在单测里稳定复现**——曾试过「退回单次 writeSync」做负对照，测试仍全绿，
  // 说明那类断言是空转的，故不写「测短写」的假测试（照 ADR/既有纪律：不留会静默失效的断言）。
  // 收敛本身有可验证的价值：单一行语义（0600、追加、JSON 完整）与两处原实现完全一致。
  describe('appendLineDurable / writeAllText', () => {
    const F = () => path.join(TMP, 'evt.jsonl')
    beforeEach(() => {
      rmSync(TMP, { recursive: true, force: true })
      mkdirSync(TMP, { recursive: true })
    })
    afterEach(() => rmSync(TMP, { recursive: true, force: true }))

    it('追加多行后按行拆开仍是完整 JSON（大行 + 多字节中文都不截断）', () => {
      const big = JSON.stringify({ type: 'tool.requested', args: { pad: 'x'.repeat(20000) } })
      const cn = JSON.stringify({
        type: 'conversation.assistant_done',
        content: '中文正文'.repeat(500),
      })
      appendLineDurable(F(), big + '\n')
      appendLineDurable(F(), cn + '\n')
      const lines = readFileSync(F(), 'utf8')
        .split('\n')
        .filter((l) => l.length > 0)
      expect(lines).toHaveLength(2)
      for (const l of lines) expect(() => JSON.parse(l)).not.toThrow()
      expect(JSON.parse(lines[1]).content.startsWith('中文正文')).toBe(true)
    })

    it('文件以 0600 创建（与两处原实现一致）', () => {
      appendLineDurable(F(), '{}\n')
      const mode = statSync(F()).mode & 0o777
      expect(mode).toBe(0o600)
    })

    it('writeAllText 把整段文本写满', () => {
      const data = 'y'.repeat(50000)
      const fd = openSync(F(), 'w', 0o600)
      try {
        writeAllText(fd, data)
      } finally {
        closeSync(fd)
      }
      expect(readFileSync(F(), 'utf8')).toBe(data)
    })
  })
})
