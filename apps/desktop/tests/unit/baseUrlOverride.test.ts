// 2026-12-01：接入端点可配置（凭据只经 env/文件，端点只是 URL）。
//
// 需求来源：产品要能指向本机网关/自建代理，模型仍限 deepseek 系列。
// 本用例锁 configStore 的端点存取与校验；gateway 的解析见 providerEndpoints。
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdirSync, rmSync } from 'node:fs'

const TMP = '/tmp/nf-unit-base-url'

vi.mock('electron', () => ({
  app: { getPath: () => TMP },
  safeStorage: { isEncryptionAvailable: () => false },
}))

import { ConfigStore } from '../../src/main/configStore'

describe('接入端点覆盖（baseURLOverride）', () => {
  let store: InstanceType<typeof ConfigStore>
  beforeEach(() => {
    rmSync(TMP, { recursive: true, force: true })
    mkdirSync(TMP, { recursive: true })
    store = new ConfigStore()
  })
  afterEach(() => rmSync(TMP, { recursive: true, force: true }))

  it('默认无覆盖 → null（回退接入方默认端点）', () => {
    expect(store.getBaseURLOverride()).toBeNull()
  })

  it('保存 http 端点并去掉尾斜杠；再次读取一致（落盘）', () => {
    const saved = store.setBaseURLOverride('http://127.0.0.1:3425/v1/')
    expect(saved).toBe('http://127.0.0.1:3425/v1')
    // 负对照：若 setBaseURLOverride 只改内存不落盘，新实例读不到
    const reloaded = new ConfigStore()
    expect(reloaded.getBaseURLOverride()).toBe('http://127.0.0.1:3425/v1')
  })

  it('非法端点被拒绝保存（返回 null、保持原值）；非 http(s) 读回 null', () => {
    store.setBaseURLOverride('https://gw.example.com/v1')
    expect(store.setBaseURLOverride('file:///etc/passwd')).toBeNull()
    // 原值未被非法输入覆盖
    expect(store.getBaseURLOverride()).toBe('https://gw.example.com/v1')
    // 负对照：若校验缺失，非法值会被保存并在此读回 'file:///etc/passwd'
  })

  it('空串/null → 清除覆盖', () => {
    store.setBaseURLOverride('http://localhost:9000/v1')
    expect(store.setBaseURLOverride(null)).toBeNull()
    expect(store.getBaseURLOverride()).toBeNull()
  })
})
