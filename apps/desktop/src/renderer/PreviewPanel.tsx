// Flow 4 S11（ADR-028）：交付包完成态的「一键安装并预览」区块。
// 状态机：idle → installing → starting → running（或 failed / skipped）。
// 安装与启动都走 tools.execute 既有通道（授权/超时/输出/端口分配全复用，不新开无授权路径）。
// 预览用系统浏览器打开——main.ts 的 setWindowOpenHandler 已把 window.open(http) 转发到系统浏览器
// （零新 IPC；CSP frame-src 'none' 下应用内 iframe 不做，见 ADR-028）。
import { useState } from 'react'
import {
  classifyInstallFailure,
  installCommandFor,
  type InstallFailure,
  type ProjectPackageManager,
} from './installFailure'

export type PreviewState =
  | { phase: 'idle' }
  | { phase: 'installing' }
  | { phase: 'starting' }
  | { phase: 'running'; url: string }
  | { phase: 'failed'; failure: InstallFailure }
  | { phase: 'skipped' }

export function PreviewPanel({
  rootPath,
  sessionId,
  packageManager,
  hasNodeModules,
}: {
  rootPath: string
  sessionId?: string
  /** 锁文件探测结果（由上层探测；缺省 npm） */
  packageManager?: ProjectPackageManager
  /** node_modules 已存在 → 跳过安装（如实显示「依赖已就绪」） */
  hasNodeModules?: boolean
}) {
  const [state, setState] = useState<PreviewState>({ phase: 'idle' })
  const pm = packageManager ?? 'npm'

  const run = async () => {
    const exec = window.neonforge.tools?.execute
    if (!exec) {
      setState({
        phase: 'failed',
        failure: classifyInstallFailure({ error: 'tools.execute 不可用（bridge 缺失）' }),
      })
      return
    }
    // 安装（node_modules 已存在则跳过——如实告知）
    let installOk = true
    if (!hasNodeModules) {
      setState({ phase: 'installing' })
      const installArgs = { command: installCommandFor(pm), dir: rootPath }
      // ADR-033：UI 明示动作经 approval:request-ticket 申请 args 指纹票据——main 的
      // tools:execute approved=true 只放行与票据指纹一致的调用（旧 bridge 无该通道时降级）。
      const ticket = window.neonforge.approval?.requestTicket
        ? await window.neonforge.approval.requestTicket('bash', installArgs, sessionId)
        : ({ ok: true } as const)
      if (!ticket.ok) {
        installOk = false
        setState({
          phase: 'failed',
          failure: classifyInstallFailure({
            error: ticket.error || '授权票据申请失败',
          }),
        })
      } else {
        const install = await exec('bash', installArgs, {
          rootPath,
          sessionId,
          approved: true,
          approvalSource: 'user',
        })
        if (!install.ok) {
          installOk = false
          setState({
            phase: 'failed',
            failure: classifyInstallFailure({
              error: install.error,
              output: typeof install.data === 'string' ? install.data : undefined,
            }),
          })
        }
      }
    }
    if (!installOk) return
    // 启动（端口由 main 分配/重新分配）
    setState({ phase: 'starting' })
    const start = await exec('start-server', { dir: rootPath }, { rootPath, sessionId })
    if (!start.ok) {
      setState({
        phase: 'failed',
        failure: classifyInstallFailure({
          error: start.error,
          output: typeof start.data === 'string' ? start.data : undefined,
        }),
      })
      return
    }
    const url =
      start.data && typeof start.data === 'object' && 'url' in start.data
        ? String((start.data as { url?: unknown }).url ?? '')
        : ''
    if (!url) {
      // 有端口但未拿到地址 = 启动中（如实告知，不冒充已运行）
      setState({
        phase: 'failed',
        failure: classifyInstallFailure({
          error: '服务已启动但未解析到地址——稍后用 check-server 确认',
        }),
      })
      return
    }
    setState({ phase: 'running', url })
  }

  return (
    <div className="nf-preview" aria-label="安装预览">
      {state.phase === 'idle' ? (
        <button
          type="button"
          className="nf-preview__btn nf-preview__btn--primary"
          onClick={() => void run()}
        >
          一键安装并预览
        </button>
      ) : null}
      {state.phase === 'installing' ? (
        <span className="nf-preview__text" role="status">
          正在安装依赖（{installCommandFor(pm)}）…
        </span>
      ) : null}
      {state.phase === 'starting' ? (
        <span className="nf-preview__text" role="status">
          {hasNodeModules ? '依赖已就绪，' : ''}正在启动…
        </span>
      ) : null}
      {state.phase === 'running' ? (
        <>
          <span className="nf-preview__text nf-preview__text--ok" role="status">
            已运行 · {state.url}
          </span>
          <button
            type="button"
            className="nf-preview__btn nf-preview__btn--primary"
            onClick={() => window.open(state.url, '_blank')}
          >
            在浏览器中打开
          </button>
        </>
      ) : null}
      {state.phase === 'failed' ? (
        <>
          <p className="nf-preview__error" role="alert">
            {state.failure.message}
          </p>
          {state.failure.actions.includes('change-port') ? (
            <button type="button" className="nf-preview__btn" onClick={() => void run()}>
              换个端口并重试
            </button>
          ) : null}
          {state.failure.actions.includes('retry') ? (
            <button type="button" className="nf-preview__btn" onClick={() => void run()}>
              重试
            </button>
          ) : null}
          {state.failure.actions.includes('details') ? (
            <details className="nf-preview__details">
              <summary>查看详情</summary>
              <pre>{state.failure.details || '（无输出）'}</pre>
            </details>
          ) : null}
          {state.failure.actions.includes('skip') ? (
            <button
              type="button"
              className="nf-preview__btn"
              onClick={() => setState({ phase: 'skipped' })}
            >
              跳过（仅编辑代码）
            </button>
          ) : null}
        </>
      ) : null}
      {state.phase === 'skipped' ? (
        <>
          <span className="nf-preview__text">已跳过安装——只编辑代码，随时可回来再装。</span>
          <button type="button" className="nf-preview__btn" onClick={() => void run()}>
            重试安装
          </button>
        </>
      ) : null}
    </div>
  )
}
