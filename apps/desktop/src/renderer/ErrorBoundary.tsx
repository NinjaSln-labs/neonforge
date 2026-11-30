// 2026-12-01 全量审计 P2：渲染层错误边界。
//
// 原实现全仓没有 ErrorBoundary——任一渲染异常（卡渲染 TypeError、坏快照进入状态、
// 第三方库抛错）都会让整棵 React 树卸载成白屏，用户除了强杀应用没有任何出口。
// 错误边界把异常收在一次渲染范围内：显示可读的恢复入口（重新加载 / 回到启动页），
// 并把错误信息落到 console 供排查。
import { Component, type ErrorInfo, type ReactNode } from 'react'

interface Props {
  children: ReactNode
  /** 兜底 UI 的「重新加载」动作（默认整页刷新） */
  onReload?: () => void
}

interface State {
  error: Error | null
}

export class ErrorBoundary extends Component<Props, State> {
  state: State = { error: null }

  static getDerivedStateFromError(error: Error): State {
    return { error }
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error('[renderer] 渲染异常已被错误边界捕获', error, info.componentStack)
  }

  private reload = (): void => {
    if (this.props.onReload) this.props.onReload()
    else window.location.reload()
  }

  render(): ReactNode {
    const { error } = this.state
    if (!error) return this.props.children
    return (
      <div className="nf-errorboundary" role="alert">
        <div className="nf-errorboundary__title">界面出了点问题，但你的项目文件没有受影响</div>
        <div className="nf-errorboundary__detail">{error.message || String(error)}</div>
        <div className="nf-errorboundary__actions">
          <button type="button" className="nf-errorboundary__btn" onClick={this.reload}>
            重新加载界面
          </button>
        </div>
      </div>
    )
  }
}
