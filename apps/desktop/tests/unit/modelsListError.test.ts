// 2026-11-29 审计修复（P1-3-20）：/models 网络失败被吞成空列表。
// 原实现 catch 里只打日志，`ok:true` + `models:[]`——调用方无从区分
// 「服务端确实没模型」与「拉取失败」，UI 于是把用户往「手动填模型 ID」引。
import { describe, it, expect, vi } from 'vitest'

vi.mock('electron', () => ({
  app: { getPath: () => '/tmp/nf-models-list', isPackaged: false },
  ipcMain: { handle: () => {} },
  BrowserWindow: { getFocusedWindow: () => null, fromWebContents: () => null },
}))

import { gateway } from '../../src/main/gateway'

describe('refreshModels 拉取失败（P1-3-20）', () => {
  it('listModels 抛错 → 返回 listError，且保留 fallback 档位', async () => {
    const realFetch = globalThis.fetch
    globalThis.fetch = (async () => {
      throw new TypeError('fetch failed')
    }) as typeof fetch
    try {
      const r = await gateway.refreshModels('commandcode', 'placeholder-key', null)
      expect(r.listError).toContain('fetch failed')
      expect(r.available).toEqual([])
      // 仍然给出可用的 fallback（不因为拉不到列表就无法对话）
      expect(r.source).toBe('fallback')
      expect(r.resolved.flash).toBeTruthy()
    } finally {
      globalThis.fetch = realFetch
    }
  })

  it('拉取成功且无 DeepSeek 模型 → 无 listError（「确实没有」不是「失败」）', async () => {
    const realFetch = globalThis.fetch
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ data: [{ id: 'gpt-4o' }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })) as typeof fetch
    try {
      const r = await gateway.refreshModels('commandcode', 'placeholder-key', null)
      expect(r.listError).toBeUndefined()
    } finally {
      globalThis.fetch = realFetch
    }
  })

  it('手填模型 ID → 即使拉取失败也走 manual（listError 仍透传）', async () => {
    const realFetch = globalThis.fetch
    globalThis.fetch = (async () => {
      throw new TypeError('offline')
    }) as typeof fetch
    try {
      const r = await gateway.refreshModels('commandcode', 'placeholder-key', 'deepseek/x')
      expect(r.source).toBe('manual')
      expect(r.resolved.flash).toBe('deepseek/x')
      expect(r.listError).toContain('offline')
    } finally {
      globalThis.fetch = realFetch
    }
  })
})
