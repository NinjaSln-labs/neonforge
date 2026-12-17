// 启动页输入分类（2026-12-17，ADR-031 / V1.5 Flow 1「<5 字 / 未识别意图 → 二选一芯片」）。
//
// 规格（docs/product/01-user-flows.md Flow 1 + 00-product-design.md §3.2）：
// - 输入少于 5 个字 + 回车 → 不直接猜测，显示二选一芯片（新建一个项目 / 打开文件夹改这个）；
// - ≥ 5 个字且可识别为「从零构建」意图 → 走 Flow 4（新建项目）；
// - ≥ 5 个字但无法识别意图 → 仍出二选一芯片。
//
// 判定是纯函数、确定性、零模型调用（启动页无网络依赖；猜错时还有芯片兜底）。
// 计数口径：「字」= 去掉空白与常见标点后的 Unicode 码点数（emoji 算 1 字）。

export const MIN_START_CHARS = 5

export type StartIntent = 'new-project' | 'ambiguous'

// 「从零构建/动手做点什么」的动作词（中文）
const BUILD_VERBS_ZH =
  /做|写|建|创建|新建|开发|设计|生成|制作|搭建|实现|画|整理|分类|合并|转换|清洗|拆分|优化|修复|排查|分析/
// 英文动作词（整词边界——避免命中普通单词片段）
const BUILD_VERBS_EN =
  /\b(build|create|make|write|design|develop|generate|fix|refactor|organize|sort|analy[sz]e|convert|merge|clean)\b/i
// 明显的「打开已有东西」线索：无动作词时宁可出芯片（芯片里有「打开文件夹改这个」）
const OPEN_HINTS = /打开|文件夹|目录|已有|现有|这个项目|我的项目|repository|repo\b/i
// 第一人称委托/意愿（配合 ≥5 字：如「X 系统出异常了，帮我看看」）
const DELEGATE_HINTS = /帮我|我要|我想|给我|麻烦/

const PUNCT_RE = /[\s，。！？、,.!?;；:：…~～\-_'"“”‘’（）()【】[\]《》<>]/g

/** 「字数」口径：去空白/标点后的码点数。 */
export function countStartChars(text: string): number {
  return [...text.replace(PUNCT_RE, '')].length
}

/** 回车时的走向：new-project = 直接走「从零开始」（Flow 4）；ambiguous = 显示二选一芯片。 */
export function startInputIntent(text: string): StartIntent {
  const raw = text.trim()
  if (!raw) return 'ambiguous'
  if (countStartChars(raw) < MIN_START_CHARS) return 'ambiguous'
  if (BUILD_VERBS_ZH.test(raw) || BUILD_VERBS_EN.test(raw)) return 'new-project'
  if (OPEN_HINTS.test(raw)) return 'ambiguous'
  if (DELEGATE_HINTS.test(raw)) return 'new-project'
  return 'ambiguous'
}
