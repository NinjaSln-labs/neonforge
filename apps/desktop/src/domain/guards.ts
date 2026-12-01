// 通用类型守卫（2026-12-01 重复实现收敛）
//
// 收敛前有 4 份同义守卫散在各处：ipcSchema 的 `isPlainObject`、protocolTools 的
// `isPlainObject`、taskSnapshot 的 `isRecord`，以及 taskSnapshot 里的 `isStringArray`。
// 语义完全一致（对象且非 null、非数组）。收敛到这里，避免「改一处漏一处」——
// 这类守卫出错是静默的（比如漏掉 `!Array.isArray` 会让数组通过对象校验）。

/** 普通对象守卫（非 null、非数组）。 */
export function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

/** 字符串数组守卫。 */
export function isStringArray(v: unknown): v is string[] {
  return Array.isArray(v) && v.every((x) => typeof x === 'string')
}
