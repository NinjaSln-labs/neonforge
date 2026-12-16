// ADR-029（非技术视图）：页面卡片派生纯映射。
import { describe, expect, it } from 'vitest'
import {
  buildPageCards,
  changedPathsFrom,
  collectHtmlCandidates,
  titleFromHtml,
  titleFromPath,
} from '../../src/renderer/pageCards'
import type { DirEntry } from '../../src/renderer/types'

const f = (path: string): DirEntry => ({
  name: path.split('/').pop() ?? path,
  path,
  kind: 'file',
})
const d = (path: string): DirEntry => ({
  name: path.split('/').pop() ?? path,
  path,
  kind: 'dir',
})

describe('collectHtmlCandidates（ADR-029 页面 = 根 + 一层子目录的 HTML）', () => {
  it('根目录 html 与一层子目录 html 都收录；非 html / 更深层不收', () => {
    const root = [f('/p/index.html'), f('/p/a.js'), d('/p/pages'), f('/p/about.htm')]
    const kids = [[f('/p/pages/b.html'), f('/p/pages/note.txt')]]
    const out = collectHtmlCandidates(root, kids)
    expect(out.map((c) => c.path)).toEqual(['/p/index.html', '/p/about.htm', '/p/pages/b.html'])
  })

  it('.htm 也收；无 html → 空', () => {
    expect(collectHtmlCandidates([f('/p/a.htm')], []).length).toBe(1)
    expect(collectHtmlCandidates([f('/p/a.js'), d('/p/x')], [[]]).length).toBe(0)
  })
})

describe('titleFromHtml / titleFromPath', () => {
  it('<title> 取到并压缩空白；无/空 → null', () => {
    expect(titleFromHtml('<html><head><title>  我的\n 博客 </title></head></html>')).toBe(
      '我的 博客',
    )
    expect(titleFromHtml('<html></html>')).toBe(null)
    expect(titleFromHtml('<title>   </title>')).toBe(null)
  })
  it('文件名去后缀（含 .htm）；空名回退「页面」', () => {
    expect(titleFromPath('/p/index.html')).toBe('index')
    expect(titleFromPath('/p/about.htm')).toBe('about')
    expect(titleFromPath('/p/.html')).toBe('页面')
  })
})

describe('changedPathsFrom（蓝点判据）', () => {
  it('applied/pending 命中；rejected/reverted/conflicted 不命中', () => {
    const set = changedPathsFrom([
      { path: '/p/a.html', status: 'applied' },
      { path: '/p/b.html', status: 'pending' },
      { path: '/p/c.html', status: 'rejected' },
      { path: '/p/d.html', status: 'reverted' },
    ])
    expect([...set]).toEqual(['/p/a.html', '/p/b.html'])
    expect(changedPathsFrom(null).size).toBe(0)
  })
})

describe('buildPageCards', () => {
  it('标题优先 <title>，失败退回文件名；蓝点与副标题一致', () => {
    const cards = buildPageCards(
      [
        { path: '/p/index.html', name: 'index.html', content: '<title>首页</title>' },
        { path: '/p/about.html', name: 'about.html', content: null },
      ],
      new Set(['/p/about.html']),
    )
    expect(cards[0]).toMatchObject({ title: '首页', changed: false, subtitle: 'HTML 页面' })
    expect(cards[1]).toMatchObject({ title: 'about', changed: true })
    expect(cards[1].subtitle).toContain('搭档改过')
  })
})
