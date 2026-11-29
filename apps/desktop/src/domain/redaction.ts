// BC-03 凭据：日志与导出脱敏（spec「日志与导出脱敏」——密钥字段被省略或掩码、
// 请求头鉴权信息不落盘）。纯函数，无 IO——写侧（timelineLogger / chatLog）调用。
//
// 2026-11-29 审计 P1-3-5：原先全库 `redact` 零命中——bash 命令、贴进对话的密钥、
// Provider 错误体全部原样落盘。
//
// 设计取舍：
// - **宁可误掩**：日志是排障素材，不是事实来源。漏掩一个真密钥的代价远大于误掩一段普通文本。
// - **不改变结构**：只在字符串层替换，保留 JSON 形状与键名（下游按 detailKeys 消费）。
// - **掩码可读**：保留前缀便于分辨「哪个环境的 key」，不保留可被拼回的尾部。

/** 替换文本（不含原文任何字符——含长度也会泄漏信息）。 */
export const REDACTED = '[REDACTED]'

/** 常见密钥形态。每条都以「足够长的随机串」为特征，避免命中普通词。 */
const SECRET_PATTERNS: ReadonlyArray<{ name: string; re: RegExp }> = [
  // OpenAI / DeepSeek / Moonshot 等：sk-...（含 sk-proj-、sk-ant- 等变体）
  { name: 'sk', re: /\bsk-[A-Za-z0-9_-]{16,}/g },
  // Anthropic
  { name: 'anthropic', re: /\bsk-ant-[A-Za-z0-9_-]{16,}/g },
  // Google API key
  { name: 'google', re: /\bAIza[0-9A-Za-z_-]{30,}/g },
  // GitHub（ghp_/gho_/ghs_/ghu_/ghr_/github_pat_）
  { name: 'github', re: /\b(?:ghp|gho|ghs|ghu|ghr)_[A-Za-z0-9]{30,}/g },
  { name: 'github-pat', re: /\bgithub_pat_[A-Za-z0-9_]{40,}/g },
  // AWS Access Key ID
  { name: 'aws', re: /\bAKIA[0-9A-Z]{16}\b/g },
  // Slack
  { name: 'slack', re: /\bxox[abprs]-[A-Za-z0-9-]{10,}/g },
  // JWT（三段 base64url，以 eyJ 开头——header 恒为 {"alg":...）
  { name: 'jwt', re: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g },
]

/** `Authorization: Bearer xxx` / `api-key: xxx` 一类的头/字段值。 */
// 注意 `\b` 在 `x-api-key` 这类连字符词上不成立（`-` 是非单词字符），故用非单词边界前瞻。
const AUTH_HEADER_RE =
  /(?<![A-Za-z0-9_-])(authorization|proxy-authorization|x-api-key|api-key|apikey|access[_-]?token|refresh[_-]?token|client[_-]?secret)(?![A-Za-z0-9_-])\s*[:=]\s*(?:"([^"]*)"|'([^']*)'|([^\s,;}"']+))/gi

/** `KEY=VALUE` 形态的环境变量赋值——仅当键名像凭据。 */
// 键名两侧用「非 [A-Za-z0-9_]」判定，而不是 `\b`——`_PASSWORD=` 这类前缀下 `\b` 不成立会漏。
// 不加 `$` 锚点：`DEBUG=true PASSWORD=hunter2 npm start` 里赋值后面还有命令。
// 值的字符集排除空白与 shell 分隔符，遇到 ` npm` 自然停住。
// 键名敏感与否在回调里判定（不在正则里做「前缀+关键词+后缀」拼接——那样要求键名≥9字符，
// 恰好等于关键词本身的 `PASSWORD` 反而匹配不上）。
const ENV_ASSIGN_RE =
  /(?<![A-Za-z0-9_])([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s,;}"'&|]+))/g

const SENSITIVE_KEY_NAME = /KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|PWD/i

/** 掩码一个值；空值原样（避免把 `KEY=` 变成 `KEY=[REDACTED]` 造成误导）。 */
function maskValue(v: string): string {
  return v.length > 0 ? REDACTED : v
}

/** 脱敏单个字符串。 */
export function redactText(input: string): string {
  if (!input) return input
  let out = input
  for (const { re } of SECRET_PATTERNS) out = out.replace(re, REDACTED)
  // `Bearer <opaque>`——很多接入方的 key 本身不匹配上面的前缀形态（纯随机串）。
  // 放在模式列表之后：`Bearer sk-...` 已被上面的 sk 规则掩掉，这里处理剩余的裸值。
  out = out.replace(/\bBearer\s+(?!\[REDACTED\])[^\s,;)"']+/gi, `Bearer ${REDACTED}`)
  out = out.replace(AUTH_HEADER_RE, (_m, name: string, dq?: string, sq?: string, bare?: string) => {
    const value = dq ?? sq ?? bare ?? ''
    const quote = dq !== undefined ? '"' : sq !== undefined ? "'" : ''
    return `${name}: ${quote}${maskValue(value)}${quote}`
  })
  out = out.replace(ENV_ASSIGN_RE, (_m, name: string, dq?: string, sq?: string, bare?: string) => {
    if (!SENSITIVE_KEY_NAME.test(name)) return _m // 键名不像凭据——原样保留（DEBUG=true 不掩）
    const value = dq ?? sq ?? bare ?? ''
    const quote = dq !== undefined ? '"' : sq !== undefined ? "'" : ''
    return `${name}=${quote}${maskValue(value)}${quote}`
  })
  return out
}

/** 脱敏任意 JSON 值（递归；只在字符串叶子上动手，键名原样保留）。
 *  detail 里常有嵌套的 args/headers——必须递归，否则 `{headers:{Authorization:...}}` 漏网。 */
export function redactValue<T>(input: T): T {
  if (typeof input === 'string') return redactText(input) as unknown as T
  if (Array.isArray(input)) return input.map((v) => redactValue(v)) as unknown as T
  if (input && typeof input === 'object') {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(input as Record<string, unknown>)) {
      // 键名本身可能是密钥形态（极少，但 `{"sk-xxx": ...}` 存在）
      out[redactText(k)] = redactValue(v)
    }
    return out as unknown as T
  }
  return input
}

/** detail 级脱敏（时间线事件载荷）。 */
export function redactDetail(detail: Record<string, unknown> | undefined): Record<string, unknown> {
  return detail ? redactValue(detail) : {}
}
