// BC-12 用量台账持久化（main）：append-only JSONL + 脱敏 CSV 导出。
// 隐私边界：只写计量字段，不写 prompt/文件内容/密钥；导出使用 in/out token 命名。
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { summarizeUsage, type UsageEntry, type UsageSummary } from '../domain/usageLedger.js'

function isUsageEntry(v: unknown): v is UsageEntry {
  if (!v || typeof v !== 'object') return false
  const e = v as Partial<UsageEntry>
  return (
    typeof e.id === 'string' &&
    typeof e.at === 'string' &&
    typeof e.provider === 'string' &&
    typeof e.model === 'string' &&
    typeof e.promptTokens === 'number' &&
    typeof e.completionTokens === 'number'
  )
}

export class UsageStore {
  constructor(private readonly filePath: string) {}

  load(): UsageEntry[] {
    try {
      if (!existsSync(this.filePath)) return []
      return readFileSync(this.filePath, 'utf-8')
        .split('\n')
        .filter(Boolean)
        .map((line) => {
          try {
            const parsed = JSON.parse(line) as unknown
            return isUsageEntry(parsed) ? parsed : null
          } catch {
            return null // 坏行跳过——不阻断查询
          }
        })
        .filter((e): e is UsageEntry => e !== null)
    } catch {
      return []
    }
  }

  record(entry: UsageEntry): void {
    try {
      const dir = path.dirname(this.filePath)
      if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
      appendFileSync(this.filePath, `${JSON.stringify(entry)}\n`, { mode: 0o600 })
    } catch {
      /* 台账写失败不阻断业务——与时间线同策略，但调用方可记录诊断 */
    }
  }

  /** 2026-11-30：可按会话与/或任务过滤（spec RT3「按会话/任务/项目/周期汇总」——此前只有会话）。 */
  summary(sessionId?: string, taskId?: string): UsageSummary {
    let entries = this.load()
    if (sessionId) entries = entries.filter((e) => e.sessionId === sessionId)
    if (taskId) entries = entries.filter((e) => e.taskId === taskId)
    return summarizeUsage(entries)
  }

  /**
   * 2026-12-04 ADR-022 A：本会话最近一次**主流**请求的真实 promptTokens（估算触发的校准基线）。
   *
   * 只取 kind 缺失/`main` 的条目：旧台账无 kind 字段，按主流处理（当时的 aux 只有压缩摘要、
   * 且 2026-11-30 之后才入账——一次性偏差可接受）。`aux` 条目压缩的是历史副本，
   * 其 prompt 量不代表主流上下文占用，用它会系统性低估。
   */
  lastMainPromptTokens(sessionId?: string): number | null {
    const entries = this.load()
    for (let i = entries.length - 1; i >= 0; i--) {
      const e = entries[i]!
      if (sessionId && e.sessionId !== sessionId) continue
      if (e.kind === 'aux') continue
      if (e.usageUnknown) continue
      return e.promptTokens
    }
    return null
  }

  exportCsv(): { ok: true; path: string } | { ok: false; error: string } {
    const target = this.filePath.replace(/\.jsonl$/, '') + '.csv'
    try {
      const dir = path.dirname(target)
      if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
      const header =
        'id,at,provider,model,in_tokens,out_tokens,reasoning_tokens,cache,cost,price_version,session_id,task_id'
      const rows = this.load().map((e) =>
        [
          e.id,
          e.at,
          e.provider,
          e.model,
          e.promptTokens,
          e.completionTokens,
          e.reasoningTokens,
          e.cache,
          e.cost === null ? 'unknown' : e.cost,
          e.priceVersion,
          e.sessionId ?? '',
          e.taskId ?? '',
        ]
          .map((v) => {
            const s = String(v)
            return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s
          })
          .join(','),
      )
      writeFileSync(target, `${header}\n${rows.join('\n')}\n`, { mode: 0o600 })
      return { ok: true, path: target }
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) }
    }
  }
}
