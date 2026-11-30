// 2026-12-01 全量审计 D-18：密钥存储后端的质量分级。
//
// Linux 上 Electron 的 safeStorage 在无密钥环的桌面会话里回退到 `basic_text`——
// 用硬编码密钥加密（`v10` 前缀 + 固定密钥），任何同用户进程都能解开。
// 原实现把这种后端照样标「系统安全存储（加密）」，是对用户的安全承诺失实。
// 分级：os_keychain（真实密钥环/DPAPI/Keychain）> obfuscated（basic_text）>
// plaintext（显式 opt-in）> none。
import { describe, it, expect } from 'vitest'
import { storageQuality } from '../../src/main/configStore'

describe('D-18 密钥存储后端质量分级', () => {
  it('encrypted + basic_text → obfuscated（不是安全存储）', () => {
    expect(storageQuality('encrypted', 'basic_text')).toBe('obfuscated')
  })

  it('encrypted + 真实密钥环 / 无后端信息 → os_keychain', () => {
    expect(storageQuality('encrypted', 'gnome_libsecret')).toBe('os_keychain')
    expect(storageQuality('encrypted', 'kwallet6')).toBe('os_keychain')
    // macOS Keychain / Windows DPAPI 没有 getSelectedStorageBackend 值
    expect(storageQuality('encrypted')).toBe('os_keychain')
  })

  it('非加密来源如实分级（明文 = plaintext；env/file = 不落盘 → none）', () => {
    expect(storageQuality('plaintext')).toBe('plaintext')
    expect(storageQuality('env')).toBe('none')
    expect(storageQuality('file')).toBe('none')
    expect(storageQuality('none')).toBe('none')
  })
})
