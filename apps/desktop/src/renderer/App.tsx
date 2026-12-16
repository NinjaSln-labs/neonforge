import { useEffect, useState, type ReactNode } from 'react'
import ConfigPage from './ConfigPage'
import StartPage from './StartPage'
import MainWorkspace from './MainWorkspace'
import { QuitConfirm } from './QuitConfirm'
import { clearSession } from './sessionStore'
import { saveProblems } from './problemStore'

// ticket 01：骨架；ticket 02：配置页；ticket 03：启动页 + 打开项目 + 文件树

type Screen = 'boot' | 'config' | 'start' | 'workspace' | 'new-project'

export default function App() {
  const [screen, setScreen] = useState<Screen>('boot')
  const [rootPath, setRootPath] = useState<string | null>(null)
  // ADR-027（Flow 8）：本次启动是否为崩溃后自动恢复（工作区顶部显示一次性恢复条）
  const [recovered, setRecovered] = useState(false)
  // 2026-08-04 启动页方案 A：启动页输入/点选的问题 → 进入工作区后自动发送首句（initialPrompt）。
  // 2026-12-14 真机修复（long-second-task-isolation 隔离探针 FAIL 根因）：**一次性消费**——
  // 该值只属于「启动页首句」，ConversationPanel 每次重挂载（新问题 chatKey+1/面板恢复）都会
  // 用 props.initialPrompt 自动发送一次；若不清除，新会话首条用户消息会变成上一任务的原句
  // （真机时间线实证：第二回合会话开头 problem.rerun=hello.js 原文，0.4s 后才收到 world.js 指令
  // ——两个任务搅进同一个回合）。进入工作区后首帧即清空：子组件挂载 effect 已在本次 commit
  // 读到原值（父级 effect 晚于子级运行），下一 tick 清空只影响后续重挂载。
  // 回到启动页再带新首句进入时 prefillPrompt 重新赋值——循环依赖 screen 条件，不被旧值卡住。
  const [prefillPrompt, setPrefillPrompt] = useState('')
  useEffect(() => {
    if (screen === 'workspace' && prefillPrompt) {
      const t = setTimeout(() => setPrefillPrompt(''), 0)
      return () => clearTimeout(t)
    }
  }, [screen, prefillPrompt])

  useEffect(() => {
    let mounted = true
    const bridge = window.neonforge
    if (!bridge?.config?.hasKey) {
      console.error('[App] window.neonforge missing — preload failed')
      setScreen('config')
      return
    }
    void bridge.config
      .hasKey()
      .then(async (v) => {
        if (!mounted) return
        if (!v) {
          setScreen('config')
          return
        }
        // ADR-027（Flow 8）：崩溃后启动且上次项目目录仍在 → 自动恢复到工作区。
        // 恢复失败（无该通道/目录已删/读取异常）一律回落启动页——自动恢复不得造假跳转。
        try {
          const s = await bridge.lifecycle?.status?.()
          if (mounted && s?.crashed && s.lastRoot) {
            setRootPath(s.lastRoot)
            setRecovered(true)
            setScreen('workspace')
            return
          }
        } catch (err) {
          console.error('[App] lifecycle.status failed', err)
        }
        if (mounted) setScreen('start')
      })
      .catch((err) => {
        console.error('[App] hasKey failed', err)
        if (mounted) setScreen('config')
      })
    return () => {
      mounted = false
    }
  }, [])

  // ADR-027：项目切换上报「上次项目」（null = 回到启动页/未打开）。
  // 恢复启动时同样上报（值不变）——语义一致，无需特判。
  useEffect(() => {
    if (screen !== 'workspace' && screen !== 'start') return
    void window.neonforge.lifecycle
      ?.setLastRoot?.(screen === 'workspace' ? rootPath : null)
      .catch((err) => console.error('[App] lifecycle.setLastRoot failed', err))
  }, [screen, rootPath])

  const openExisting = async () => {
    const path = await window.neonforge.workspace.openFolder()
    if (!path) return
    setRootPath(path)
    setScreen('workspace')
  }

  // ADR-027：退出确认层挂在**所有屏幕**（启动页/配置页上退出同样要确认——
  // 拦截发生在主进程，渲染层任何一屏都必须有监听者，否则确认请求无人应答、退出被卡住）。
  const withQuitConfirm = (content: ReactNode) => (
    <>
      {content}
      <QuitConfirm />
    </>
  )

  if (screen === 'boot') return withQuitConfirm(<div className="nf-app" />)

  if (screen === 'config') {
    return withQuitConfirm(
      <div className="nf-app nf-app--config">
        <ConfigPage onDone={() => setScreen('start')} />
      </div>,
    )
  }

  if (screen === 'start') {
    return withQuitConfirm(
      <div className="nf-app nf-app--start">
        <StartPage
          onOpenProject={(prefill) => {
            setPrefillPrompt(prefill)
            void openExisting()
          }}
          onNewProject={(prefill) => {
            setPrefillPrompt(prefill)
            // 2026-11-30 P1-4：清的是**当前**项目根下的会话存档（存档已按 rootPath 分键）
            clearSession(rootPath)
            saveProblems([])
            setRootPath(null)
            setScreen('workspace')
          }}
        />
      </div>,
    )
  }

  if (screen === 'workspace') {
    return withQuitConfirm(
      <MainWorkspace
        rootPath={rootPath ?? null}
        recovered={recovered}
        onRecoveredDismiss={() => setRecovered(false)}
        onBackStart={() => {
          setRootPath(null)
          setScreen('start')
        }}
        onKeyExpired={() => setScreen('config')}
        onProjectCreated={(p) => setRootPath(p)}
        initialPrompt={prefillPrompt}
      />,
    )
  }

  return null
}
