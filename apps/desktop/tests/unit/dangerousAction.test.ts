import { describe, it, expect } from 'vitest'
import { isDangerousAction } from '../../src/domain/dangerousAction'
import { classifyReadonly } from '../../src/domain/conversationState'

// ADR-023：危险动作单一判定源——「危险永远单独确认」的唯一谓词。
// 口径 = 后果（不可逆/破坏性/外部影响），不是「非只读」：npm install / node 脚本 / 构建
// 属于常规执行（快速路径随方案授权直接跑），只有删除/根外写/全局安装/发布/外网写才危险。
describe('isDangerousAction（ADR-023 单一判定源）', () => {
  const root = '/test/proj'

  it('删除类 bash → bash-delete（含链式段）', () => {
    expect(isDangerousAction('bash', { command: 'rm -rf build' })).toMatchObject({
      dangerous: true,
      reason: 'bash-delete',
    })
    expect(isDangerousAction('bash', { command: 'truncate -s 0 a.log' })).toMatchObject({
      dangerous: true,
      reason: 'bash-delete',
    })
    expect(isDangerousAction('bash', { command: 'cd x && rm -rf y' })).toMatchObject({
      dangerous: true,
      reason: 'bash-delete',
    })
  })

  it('全局安装 → global-install；发布/推送 → publish', () => {
    expect(isDangerousAction('bash', { command: 'npm i -g typescript' })).toMatchObject({
      dangerous: true,
      reason: 'global-install',
    })
    expect(isDangerousAction('bash', { command: 'sudo npm install -g pnpm' })).toMatchObject({
      dangerous: true,
      reason: 'global-install',
    })
    expect(isDangerousAction('bash', { command: 'npm publish --access public' })).toMatchObject({
      dangerous: true,
      reason: 'publish',
    })
    expect(isDangerousAction('bash', { command: 'git push origin main' })).toMatchObject({
      dangerous: true,
      reason: 'publish',
    })
  })

  it('外网网络动作 → network-write；localhost 只读 → 非危险', () => {
    expect(
      isDangerousAction('bash', { command: 'curl -s https://api.example.com/data' }),
    ).toMatchObject({ dangerous: true, reason: 'network-write' })
    expect(
      isDangerousAction('bash', { command: 'curl -s http://localhost:5190/health' }),
    ).toMatchObject({ dangerous: false })
    expect(
      isDangerousAction('bash', { command: 'curl -X POST https://api.example.com/x' }),
    ).toMatchObject({ dangerous: true, reason: 'external-write' })
  })

  it('常规执行（安装/构建/跑脚本/测试）→ 非危险（快速路径直接跑）', () => {
    for (const command of [
      'npm install three vite',
      'npm run build',
      'node check.js',
      'sleep 10',
      'npx vitest run',
      'ls -la',
    ]) {
      expect(isDangerousAction('bash', { command }).dangerous, command).toBe(false)
    }
  })

  it('根外写 → root-out；根内写与非文件工具非危险', () => {
    expect(isDangerousAction('write', { path: '/etc/hosts' }, { rootPath: root })).toMatchObject({
      dangerous: true,
      reason: 'root-out',
    })
    expect(
      isDangerousAction('write', { path: '/test/proj/src/a.ts' }, { rootPath: root }),
    ).toMatchObject({ dangerous: false })
    expect(isDangerousAction('read', { path: '/etc/hosts' }, { rootPath: root })).toMatchObject({
      dangerous: false,
    })
  })

  it('与 classifyReadonly 口径关系：危险命令必为 hazardous（防两边漂移）', () => {
    for (const command of ['rm -rf x', 'npm i -g x', 'curl -X POST https://a.com', 'git push']) {
      expect(classifyReadonly('bash', command)).toBe('hazardous')
      expect(isDangerousAction('bash', { command }).dangerous).toBe(true)
    }
    // 反向不成立是设计：hazardous ⊋ dangerous（安装/构建是 hazardous 但非危险确认项）
    expect(classifyReadonly('bash', 'npm install x')).toBe('hazardous')
    expect(isDangerousAction('bash', { command: 'npm install x' }).dangerous).toBe(false)
  })
})
