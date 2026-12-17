// BC-02 授权票据 args 指纹（V2 / ADR-033）：防「批 A 跑 B」TOCTOU。
//
// 纯函数层：`canonicalJson` 把 JSON 值规范化为键序无关的确定性串；`argsFingerprint` =
// djb2(工具名 + '\n' + canonicalJson(args)) 的十六进制 + 原文长度十六进制。
// 票据签发（main 流式 tool-call / approval:request-ticket）与核销（tools:execute approved=true）
// 两端各算一次指纹，逐字一致才放行——参数被替换即不匹配。

/** 确定性 JSON 序列化：对象键升序、递归；对象里的 undefined 字段省略，数组里的 undefined 变 null（与 JSON.stringify 同语义）。 */
export function canonicalJson(value: unknown): string {
  if (value === null) return 'null'
  if (typeof value !== 'object') return JSON.stringify(value) ?? 'null'
  if (Array.isArray(value)) {
    return `[${value.map((v) => (v === undefined ? 'null' : canonicalJson(v))).join(',')}]`
  }
  const obj = value as Record<string, unknown>
  const keys = Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort()
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(',')}}`
}

/** djb2（无符号 32 位） */
export function djb2Hash(text: string): number {
  let h = 5381
  for (let i = 0; i < text.length; i++) h = ((h << 5) + h + text.charCodeAt(i)) | 0
  return h >>> 0
}

/** 工具调用 args 指纹：`<djb2 hex>_<串长 hex>`（工具名参与——不同工具同参数不串指纹） */
export function argsFingerprint(name: string, args: Record<string, unknown>): string {
  const s = `${name}\n${canonicalJson(args ?? {})}`
  return `${djb2Hash(s).toString(16)}_${s.length.toString(16)}`
}
