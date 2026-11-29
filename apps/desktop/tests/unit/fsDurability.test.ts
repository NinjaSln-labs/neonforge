// 落盘耐久性小工具（2026-11-29 审计第 4 节：5 份 syncDirBestEffort / 2 份 safeName 的去重落点）
// 这些函数刻意「尽力而为」——测试重点不是让 fsync 失败，而是锁定**不该抛**与**清洗语义**。
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { safeFileName, syncDirBestEffort } from '../../src/main/fsDurability'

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
})
