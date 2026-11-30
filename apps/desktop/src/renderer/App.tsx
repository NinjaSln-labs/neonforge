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
  // 2026-08-04 启动页方案 A：启动页输入/点选的问题 → 进入工作区后预填对话输入框（不自动发送）
  const [prefillPrompt, setPrefillPrompt] = useState('')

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
