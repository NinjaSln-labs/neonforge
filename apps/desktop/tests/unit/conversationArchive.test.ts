// 2026-12-04 ADR-022 E：压缩标记（请求历史缓存）领域层测试。
// 标记把「摘要覆盖到存档的哪条消息」锚在存档本身上——UI 存档永远完整（ADR-013），
// 请求历史 = system(摘要) + 边界之后的存档尾部。本文件锁边界映射的全部规则。
import { describe, it, expect } from 'vitest'
import {
  markerIndex,
  isMarkerUsable,
  archiveTail,
  boundaryAfterCut,
  countUsersBefore,
  prepareMarkerForSave,
  type CompactionMarker,
} from '../../src/domain/conversationArchive'

type M = { id?: string; role: string }

const m = (id: string, role: string): M => ({ id, role })
const marker = (atMsgId: string | null, summary = '摘要'): CompactionMarker => ({
  summary,
  atMsgId,
  at: '2026-12-04T00:00:00.000Z',
})

// 存档形态：user → assistant(toolCalls) → tool → user → assistant …
const archive: M[] = [
  m('a1', 'user'),
  m('a2', 'assistant'),
  m('a3', 'tool'),
  m('a4', 'user'),
  m('a5', 'assistant'),
  m('a6', 'user'),
  m('a7', 'assistant'),
]

describe('markerIndex（边界消息定位）', () => {
  it('找到边界消息的下标', () => {
    expect(markerIndex(archive, marker('a3'))).toBe(2)
  })

  it('边界消息不在存档 → -1（存档被换过）', () => {
    expect(markerIndex(archive, marker('gone'))).toBe(-1)
  })

  it('atMsgId=null（窗口前）→ -1（不用位置锚定）', () => {
    expect(markerIndex(archive, marker(null))).toBe(-1)
  })
})

describe('isMarkerUsable（标记仍可用于构建请求历史）', () => {
  it('边界在存档且之后还有消息 → 可用', () => {
    expect(isMarkerUsable(archive, marker('a2'))).toBe(true)
  })

  it('边界是最后一条 → 不可用（kept 无内容——ADR-022 D 至少保留尾部）', () => {
    expect(isMarkerUsable(archive, marker('a7'))).toBe(false)
  })

  it('边界已不在存档 → 不可用', () => {
    expect(isMarkerUsable(archive, marker('gone'))).toBe(false)
  })

  it('atMsgId=null：存档非空即可用', () => {
    expect(isMarkerUsable(archive, marker(null))).toBe(true)
    expect(isMarkerUsable([], marker(null))).toBe(false)
  })
})

describe('archiveTail（请求历史所需的存档尾部）', () => {
  it('有标记 → 边界之后的消息', () => {
    const r = archiveTail(archive, marker('a3'))
    expect(r.tail.map((x) => x.id)).toEqual(['a4', 'a5', 'a6', 'a7'])
    expect(r.fromIndex).toBe(3)
    expect(r.boundary).toBe('a3')
  })

  it('无标记 → 整个存档', () => {
    const r = archiveTail(archive, null)
    expect(r.tail.length).toBe(7)
    expect(r.fromIndex).toBe(0)
  })

  it('标记失效（边界不在）→ 退回整个存档', () => {
    const r = archiveTail(archive, marker('gone'))
    expect(r.tail.length).toBe(7)
    expect(r.fromIndex).toBe(0)
  })

  it('atMsgId=null → 整个存档（摘要覆盖窗口之前的历史）', () => {
    const r = archiveTail(archive, marker(null))
    expect(r.tail.length).toBe(7)
    expect(r.fromIndex).toBe(0)
    expect(r.boundary).toBeNull()
  })
})

describe('boundaryAfterCut（本轮摘要覆盖到存档哪条消息）', () => {
  // 场景：候选请求历史切在存档第 3 条（a4）之前——被覆盖的 user 数 = 1（a1）
  it('覆盖 1 个 user → 新边界 = 被覆盖区间最后一条（a3）', () => {
    expect(boundaryAfterCut(archive, 0, 1, null)).toBe('a3')
  })

  it('覆盖 0 个 user（无新存档消息被覆盖）→ 沿用旧边界', () => {
    expect(boundaryAfterCut(archive, 0, 0, 'a2')).toBe('a2')
    expect(boundaryAfterCut(archive, 0, 0, null)).toBeNull()
  })

  it('从旧边界之后继续增量压缩：只数尾部里的 user', () => {
    // fromIndex=3（a4 起）：tail = [a4 user, a5 assistant, a6 user, a7 assistant]
    // 覆盖 1 个 user（a4）→ 新边界 = a5
    expect(boundaryAfterCut(archive, 3, 1, 'a3')).toBe('a5')
  })

  it('防御分支：所有尾部 user 都被覆盖 → 锚到最后一条存档消息', () => {
    expect(boundaryAfterCut(archive, 3, 9, 'a3')).toBe('a7')
  })

  it('空尾部 → 沿用旧边界', () => {
    expect(boundaryAfterCut(archive, 7, 0, 'a6')).toBe('a6')
  })
})

describe('countUsersBefore（请求历史里 cutIndex 之前的 user 数）', () => {
  const history = [
    { role: 'system', content: '摘要' }, // 压缩摘要 system 行——不计数
    { role: 'user', content: 'u1' },
    { role: 'assistant', content: 'a1', tool_calls: [{}] },
    { role: 'tool', content: 't1' },
    { role: 'user', content: 'u2' },
  ]

  it('数到 cutIndex 为止的 user（不含 cutIndex 本身）', () => {
    // cutIndex=4 → 数 idx 0..3 → 只有 u1
    expect(countUsersBefore(history, 4)).toBe(1)
    expect(countUsersBefore(history, 1)).toBe(0)
    // cutIndex=5 → 数 idx 0..4 → u1、u2
    expect(countUsersBefore(history, 5)).toBe(2)
  })

  it('越界裁剪到 [0, length]', () => {
    expect(countUsersBefore(history, 99)).toBe(2)
    expect(countUsersBefore(history, -3)).toBe(0)
  })
})

describe('prepareMarkerForSave（SESSION_MAX 截断后重锚）', () => {
  it('无标记 → null', () => {
    expect(prepareMarkerForSave(null, archive, archive.slice(-3))).toBeNull()
  })

  it('未截断（kept 与存档等长）→ 原样保留', () => {
    expect(prepareMarkerForSave(marker('a3'), archive, archive)).toEqual(marker('a3'))
  })

  it('边界随截断被丢弃 → 重锚为 null（覆盖范围延伸到窗口之前）', () => {
    // kept = 最近 3 条（a5,a6,a7）——边界 a3 被截掉
    const kept = archive.slice(-3)
    expect(prepareMarkerForSave(marker('a3'), archive, kept)?.atMsgId).toBeNull()
  })

  it('边界仍在 kept 内 → 原样保留', () => {
    const kept = archive.slice(-4) // a4..a7——边界 a3 不在，但…
    // a4 起为 kept，边界 a3 在 kept 之前 → 重锚（摘要覆盖的 a1-a3 已被截掉）
    expect(prepareMarkerForSave(marker('a3'), archive, kept)?.atMsgId).toBeNull()
    // 边界 a6 在 kept 内 → 保留
    expect(prepareMarkerForSave(marker('a6'), archive, archive.slice(-3))?.atMsgId).toBe('a6')
  })

  it('atMsgId=null 的标记原样保留', () => {
    expect(prepareMarkerForSave(marker(null), archive, archive.slice(-3))).toEqual(marker(null))
  })

  it('摘要正文不因重锚丢失', () => {
    const m2 = marker('a3', '很长的五节摘要正文')
    const kept = archive.slice(-3)
    const out = prepareMarkerForSave(m2, archive, kept)
    expect(out?.summary).toBe('很长的五节摘要正文')
    expect(out?.atMsgId).toBeNull()
  })
})
