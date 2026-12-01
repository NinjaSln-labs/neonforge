// 发送入参（2026-12-01 收敛：原在 useChatEngine / ConversationPanel / useChatStream 各写一遍，
// 同一接口三份内联声明——加字段（如 fromCard）要改三处，漏改即静默类型漂移）。
//
// 语义：
// - silent：系统自动消息（StuckDetector 续聊等），不是用户输入——直接处理并打断当前回合
// - text：直送文本（不动输入框，保留用户草稿）
// - queued：排队衔接（当前回合结束后自动发送）
// - clarification：结构化澄清回答（跳过 pending 文本分流——它不是用文字确认/拒绝决策点）
// - fromCard：确认卡按钮的固定文案（不是用户新输入——不建问题、不覆盖 rerunPrompt）
export interface SendOptions {
  silent?: boolean
  text?: string
  queued?: boolean
  clarification?: boolean
  fromCard?: boolean
}

/** 统一的发送函数形态（卡按钮/外部事件/续聊共用）。 */
export type SendFn = (opts?: SendOptions) => Promise<void>
