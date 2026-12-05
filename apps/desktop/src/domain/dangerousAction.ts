// ADR-023：危险动作单一判定源（「危险永远单独确认」的唯一产品级谓词）。
//
// 口径（与用户对齐的确认点分类一致——确认只按后果分配，不按流程分配）：
//   危险 = 不可逆/破坏性后果（删除类命令、根外写、外网写、全局安装、发布/推送）
//   非危险 = 常规执行（npm install/build/test、node 脚本、git 读、项目内写）——由粒度档治理
//
// 设计边界：命令形状识别主源仍是 conversationState.classifyReadonly；本文件在其之上给出
// 产品级「危险」谓词 + 审计原因分类。新危险形态只改这两处之一，不新增平行判定。
//
// 注意：classifyReadonly 的 hazardous 范围更宽（fail-closed 地覆盖一切非只读命令）——那是
// **授权门**的口径（非只读即需批准）；本谓词是**确认门**的口径（危险才强制单独确认）。
// 两者不互换：快速路径下非危险 bash（install/build/test）随方案授权直接执行；危险 bash 永远出卡。
import { classifyReadonly, isPathInsideRoot } from './conversationState.js'

export type DangerousReason =
  | 'bash-delete' // 删除/覆盖类命令（rm/rmdir/unlink/shred/truncate/dd）
  | 'root-out' // 根外写（write/edit 目标在项目根外）
  | 'global-install' // 全局依赖安装（npm i -g / pnpm add -g / yarn global …）
  | 'publish' // 发布/推送制品（npm publish / cargo publish / gh release / docker push / git push）
  | 'external-write' // 外网写（curl/wget 带写副作用标志）
  | 'network-write' // 非 localhost 的网络动作（外网请求）

export interface DangerousVerdict {
  dangerous: boolean
  reason?: DangerousReason
}

const DELETE_HEADS = /^(rm|rmdir|unlink|shred|truncate|dd)\s/
const GLOBAL_INSTALL =
  /^(?:npm|pnpm|yarn|bun)(?:\s+(?:i|install|add|global))\s+(-g|--global|global)\s/
const PUBLISH = /^(?:npm\s+publish|cargo\s+publish|gh\s+release|docker\s+push|git\s+push)/

/**
 * 危险动作判定（fail-closed 的边界：只有明确列入危险清单的形态才 dangerous=true；
 * 其余非只读命令交给授权门/粒度档处理）。
 */
export function isDangerousAction(
  name: string,
  args: Record<string, unknown> | undefined,
  ctx: { rootPath?: string | null } = {},
): DangerousVerdict {
  const command = String(args?.command ?? '')
  const kind = classifyReadonly(name, command)

  if (name === 'write' || name === 'edit') {
    const rawPath = String(args?.path ?? args?.filePath ?? '').trim()
    // 根外写：只判绝对路径（相对路径由门控的清单/根边界另行处理；这里不重复推断基准）
    if (rawPath.startsWith('/') && ctx.rootPath && !isPathInsideRoot(rawPath, ctx.rootPath)) {
      return { dangerous: true, reason: 'root-out' }
    }
    // 常规 write/edit 不是「危险动作」——由粒度档 + 清单边界治理（ADR-023 三分流）
    return { dangerous: false }
  }

  if (name !== 'bash') return { dangerous: false }
  if (kind === 'readonly') return { dangerous: false }

  const c = command.trim().replace(/^sudo\s+/, '')

  if (kind === 'network-read') {
    // network-read = curl/wget 无写副作用；non-localhost 网络动作仍需单独确认
    const isLocalhost = /(?:^|\s)(?:http:\/\/)?(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?/.test(
      command,
    )
    return isLocalhost ? { dangerous: false } : { dangerous: true, reason: 'network-write' }
  }

  // hazardous：按命令头归类危险原因；未列入危险清单的常规命令非危险
  if (GLOBAL_INSTALL.test(c)) return { dangerous: true, reason: 'global-install' }
  if (PUBLISH.test(c)) return { dangerous: true, reason: 'publish' }
  if (/^(?:curl|wget)\s/.test(c)) return { dangerous: true, reason: 'external-write' }
  if (DELETE_HEADS.test(c)) return { dangerous: true, reason: 'bash-delete' }
  // 链式命令中任一非只读段命中危险头（`cd x && rm -rf y`）——段级扫描
  const segments = c.split(/[;&|]+/).map((s) => s.trim().replace(/^sudo\s+/, ''))
  for (const seg of segments) {
    if (GLOBAL_INSTALL.test(seg)) return { dangerous: true, reason: 'global-install' }
    if (PUBLISH.test(seg)) return { dangerous: true, reason: 'publish' }
    if (/^(?:curl|wget)\s/.test(seg) && classifyReadonly('bash', seg) === 'hazardous') {
      return { dangerous: true, reason: 'external-write' }
    }
    if (DELETE_HEADS.test(seg)) return { dangerous: true, reason: 'bash-delete' }
  }
  return { dangerous: false }
}
