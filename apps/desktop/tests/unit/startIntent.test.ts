// 2026-12-17（ADR-031 / V1.5 Flow 1）：启动页输入分类纯函数——<5 字/未识别意图 → 二选一芯片。
import { describe, it, expect } from 'vitest'
import { countStartChars, startInputIntent, MIN_START_CHARS } from '../../src/renderer/startIntent'

describe('countStartChars（字数口径：去空白/标点后的码点数）', () => {
  it('空串/纯空白/纯标点 → 0', () => {
    expect(countStartChars('')).toBe(0)
    expect(countStartChars('   \n\t')).toBe(0)
    expect(countStartChars('，。！？')).toBe(0)
  })

  it('空白与常见标点不计入；emoji 算 1 字', () => {
    expect(countStartChars('做 个 游 戏')).toBe(4)
    expect(countStartChars('做一个，小游戏！')).toBe(6)
    expect(countStartChars('😀😀')).toBe(2)
  })
})

describe('startInputIntent（回车走向：new-project 直走 Flow 4 / ambiguous 出二选一芯片）', () => {
  it('少于 5 个字 → ambiguous（不直接猜测）', () => {
    expect(startInputIntent('')).toBe('ambiguous')
    expect(startInputIntent('   ')).toBe('ambiguous')
    expect(startInputIntent('做个游戏')).toBe('ambiguous') // 4 字
    expect(startInputIntent('你好！')).toBe('ambiguous')
    expect(startInputIntent('做 个 游 戏')).toBe('ambiguous') // 空白不计
  })

  it('恰好 5 个字 + 可识别动作 → new-project（边界）', () => {
    expect(MIN_START_CHARS).toBe(5)
    expect(startInputIntent('写一个爬虫')).toBe('new-project')
    expect(startInputIntent('帮我做网页')).toBe('new-project')
  })

  it('≥ 5 字 + 从零构建动作词（中文）→ new-project', () => {
    expect(startInputIntent('帮我做个记账工具')).toBe('new-project')
    expect(startInputIntent('我要做一个3D射击小游戏')).toBe('new-project')
    expect(startInputIntent('把发票分类整理一下')).toBe('new-project')
    expect(startInputIntent('修复登录页面的样式')).toBe('new-project')
    expect(startInputIntent('做一个设计类小游戏')).toBe('new-project')
  })

  it('≥ 5 字 + 第一人称委托（无动作词也识别，如场景卡例句）→ new-project', () => {
    expect(startInputIntent('X 系统今天出异常了，帮我看看')).toBe('new-project')
  })

  it('≥ 5 字 + 英文动作词（整词边界）→ new-project', () => {
    expect(startInputIntent('build a todo app')).toBe('new-project')
    expect(startInputIntent('create a landing page')).toBe('new-project')
    expect(startInputIntent('remake this page')).toBe('ambiguous') // 片段 remake 不误命中 make
  })

  it('≥ 5 字但无法识别意图 → ambiguous（仍出二选一芯片）', () => {
    expect(startInputIntent('今天天气怎么样')).toBe('ambiguous')
    expect(startInputIntent('你好你好你好你好')).toBe('ambiguous')
    expect(startInputIntent('hello world')).toBe('ambiguous')
    expect(startInputIntent('看看这个')).toBe('ambiguous')
  })

  it('打开已有东西的线索优先于委托词 → ambiguous（芯片里有「打开文件夹改这个」）', () => {
    expect(startInputIntent('打开我的项目文件夹')).toBe('ambiguous')
    expect(startInputIntent('帮我打开我的项目文件夹')).toBe('ambiguous')
    expect(startInputIntent('看看这个已有项目的报错')).toBe('ambiguous')
  })
})
