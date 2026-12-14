import { useEffect, useState } from 'react'
import ConfigPage from './ConfigPage'
import StartPage from './StartPage'
import MainWorkspace from './MainWorkspace'
import { clearSession } from './sessionStore'
import { saveProblems } from './problemStore'

// ticket 01：骨架；ticket 02：配置页；ticket 03：启动页 + 打开项目 + 文件树

type Screen = 'boot' | 'config' | 'start' | 'workspace' | 'new-project'

export default function App() {
  const [screen, setScreen] = useState<Screen>('boot')
  const [rootPath, setRootPath] = useState<string | null>(null)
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
      .then((v) => {
        if (mounted) setScreen(v ? 'start' : 'config')
      })
      .catch((err) => {
        console.error('[App] hasKey failed', err)
        if (mounted) setScreen('config')
      })
    return () => {
      mounted = false
    }
  }, [])

  const openExisting = async () => {
    const path = await window.neonforge.workspace.openFolder()
    if (!path) return
    setRootPath(path)
    setScreen('workspace')
  }

  if (screen === 'boot') return <div className="nf-app" />

  if (screen === 'config') {
    return (
      <div className="nf-app nf-app--config">
        <ConfigPage onDone={() => setScreen('start')} />
      </div>
    )
  }

  if (screen === 'start') {
    return (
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
      </div>
    )
  }

  if (screen === 'workspace') {
    return (
      <MainWorkspace
        rootPath={rootPath ?? null}
        onBackStart={() => {
          setRootPath(null)
          setScreen('start')
        }}
        onKeyExpired={() => setScreen('config')}
        onProjectCreated={(p) => setRootPath(p)}
        initialPrompt={prefillPrompt}
      />
    )
  }

  return null
}
