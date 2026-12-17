import { app, BrowserWindow, Menu, shell } from 'electron'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { existsSync, appendFileSync } from 'node:fs'
import { registerIpc } from './ipc.js'
import { getMcpManager } from './mcpManager.instance.js'
import { killAllSubprocesses } from './tools.js'
// 2026-08-06 设计层升级（服务生命周期独立）：服务进程退出清理（与 bash 子进程同路径）
import { stopAllServices } from './serviceManager.js'
// 2026-11-30 全量审计 P1-17：LSP 子进程退出清理（原退出路径不 disconnect——语言服务器成孤儿）
import { lsp } from './lsp.js'
import { TEST_HOOKS } from './testHooks.js'
import { configStore } from './configStore.js'
import { setTimelineUserData, drainTimelineDlq, drainTimelineOutbox } from './timelineLogger.js'
import { drainStateTransactions } from './stateTransaction.instance.js'
import { getLifecycleStore } from './lifecycleStore.instance.js'
import { getQuitGuard } from './quitGuard.instance.js'
import { runUsagePeriodClose } from './usagePeriodClose.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

// 2026-08-06（用户两次报错）：console.log 写 stdout 管道破裂（EPIPE——终端 `electron . | head` 等管道提前关闭）不该崩主进程——
// 兜底记录到文件（Electron 主进程因 console 管道破裂崩溃是「为了日志而崩」——streamChat gateway.js:116 的 console.log 触发）
process.on('uncaughtException', (err) => {
  try {
    appendFileSync(
      path.join(process.env.HOME ?? '/tmp', 'nf-electron-uncaught.log'),
      `${new Date().toISOString()} ${err?.message ?? String(err)}\n`,
    )
  } catch {
    /* 兜底失败也忽略——不能二次崩溃 */
  }
})

// 单实例（2026-08-03 优化）：同时只能运行一个 NeonForge——第二个实例启动即退出，并聚焦已有实例主窗口
// 必须在 app ready 前获取锁；锁按 app 用户数据目录（app name）作用域
// 2026-08-06 测试隔离：NF_TEST_USERDATA → 独立 userData
// configStore 在 import 期已用默认 userData 构造——setPath 后必须 reload，否则空 UD 仍读到本机 Key（跳过钥匙页）
if (TEST_HOOKS.testUserData) {
  app.setPath('userData', TEST_HOOKS.testUserData)
  configStore.reload()
}
setTimelineUserData(app.getPath('userData'))
const gotTheLock = app.requestSingleInstanceLock()

if (!gotTheLock) {
  app.quit()
} else {
  // ADR-027（Flow 8）：崩溃标记判定——本次是否由上次异常退出（SIGKILL/崩溃）遗留。
  // 必须在拿到单实例锁之后（第二实例不得判定/改写共享状态）。
  getLifecycleStore().beginRun()
  // P1-02：重放必须在拿到单实例锁之后——第二个实例不得改写/删除共享日志文件
  // ① 跨存储事务 WAL：先补状态写入与领域事件（事件进入 timeline outbox）
  try {
    const result = drainStateTransactions()
    if (result.error) {
      console.error('[state-tx] 启动重放未完成', result.error, 'remaining=' + result.remaining)
    }
  } catch (e) {
    console.error('[state-tx] 启动重放失败', e)
  }
  // ② 旧 DLQ（轻量 Outbox 之前的失败事件）
  try {
    drainTimelineDlq()
  } catch (e) {
    console.error('[timeline] DLQ 启动重放失败', e)
  }
  // ③ timeline outbox 最后重放（吸收 ①② 新入队事件）
  try {
    const result = drainTimelineOutbox()
    if (result.error) {
      console.error(
        '[timeline] Outbox 启动重放未完成',
        result.error,
        'remaining=' + result.remaining,
      )
    }
  } catch (e) {
    console.error('[timeline] Outbox 启动重放失败', e)
  }
  app.on('second-instance', () => {
    const win = BrowserWindow.getAllWindows()[0]
    if (win) {
      if (win.isMinimized()) win.restore()
      win.focus()
    }
  })

  function createWindow() {
    const preloadPath = path.join(__dirname, '../preload/preload.cjs')
    if (!existsSync(preloadPath)) {
      console.error('[main] preload missing:', preloadPath)
    }

    const win = new BrowserWindow({
      width: 1280,
      height: 800,
      // 2026-08-04 审计修复（D1）：三栏布局（240+1fr+380）最小可用宽度——窄窗中栏被挤压至 278px 不可用（实测 900×600）
      minWidth: 1080,
      minHeight: 680,
      show: false, // 等 ready-to-show 再显示——避免启动闪烁（默认最大化）
      title: 'NeonForge',
      backgroundColor: '#1a1b1e', // D3 tokens: 深色主题背景
      webPreferences: {
        preload: preloadPath,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: false,
      },
    })

    // 启动默认最大化（2026-08-03 用户优化）——铺满屏幕但保留标题栏/菜单栏
    // v38 修复：macOS 窗口状态恢复（restorable——记住上次关闭的窗口 frame）可能在显示时覆盖 maximize
    // → 先 show 再延迟 maximize——上次非最大化关闭也不残留，启动必铺满（「有时候不是全屏」根治）
    win.once('ready-to-show', () => {
      win.show()
      setTimeout(() => {
        if (!win.isDestroyed()) win.maximize()
      }, 30)
    })

    win.webContents.on('preload-error', (_e, pathFailed, err) => {
      console.error('[main] preload-error', pathFailed, err)
    })

    // 2026-11-24 审计（Electron 加固）：产品是本地工作台，渲染进程无需打开新窗口/跳站外 URL——
    // 一律拒绝（外链交给系统浏览器由用户判断）；应用内导航只允许开发服务器或打包渲染页。
    // ADR-027（Flow 8）：有未决改动时拦截关窗——确认层弹在窗口上（关掉窗口后再拦已无处显示）。
    win.on('close', (event) => {
      getQuitGuard().onWindowClose(event)
    })
    win.webContents.setWindowOpenHandler(({ url }) => {
      // 外链交给系统浏览器；打不开（无默认浏览器/被拦截）不阻断应用——用户仍可复制链接
      if (/^https?:\/\//.test(url)) void shell.openExternal(url).catch(() => {})
      return { action: 'deny' }
    })
    win.webContents.on('will-navigate', (event, url) => {
      const allowed = process.env.VITE_DEV_SERVER_URL
        ? url.startsWith(process.env.VITE_DEV_SERVER_URL)
        : /^file:\/\//.test(url)
      if (!allowed) {
        event.preventDefault()
        // 外链交给系统浏览器；打不开（无默认浏览器/被拦截）不阻断应用——用户仍可复制链接
        if (/^https?:\/\//.test(url)) void shell.openExternal(url).catch(() => {})
      }
    })

    // V1 仅深色主题（D0 §8 / D3 tokens）
    if (process.env.VITE_DEV_SERVER_URL) {
      win.loadURL(process.env.VITE_DEV_SERVER_URL)
    } else {
      win.loadFile(path.join(__dirname, '../renderer/index.html'))
    }

    if (TEST_HOOKS.debug) {
      win.webContents.openDevTools({ mode: 'detach' })
    }
  }

  app.whenReady().then(() => {
    // 2026-08-05 用户反馈（「启动清固定端口会误杀用户进程」→ 修正）：只清 NeonForge 自己记录的子进程（PID 文件）
    // ——不碰任何端口/用户进程；上次异常退出（SIGKILL）残留的 dev server 在此清理
    killAllSubprocesses()
    // 2026-08-04 体验修复：隐藏默认应用菜单（全屏时顶部不再显示「Electron」菜单栏——产品化；Cmd+Q/Cmd+C 等系统快捷键仍由窗口/系统兜底）
    Menu.setApplicationMenu(null)
    registerIpc()
    // ADR-032：周期结算——启动时把已结束且未关账的自然月各结算一次（应用关着时跨月）
    try {
      runUsagePeriodClose()
    } catch (e) {
      console.error('[usage-period] 周期结算检查失败', e)
    }
    createWindow()
    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow()
    })
  })

  app.on('window-all-closed', () => {
    // 2026-08-05 用户反馈 1：关窗也清理子进程（单窗口应用——关窗即退出语义；macOS 不 quit 但清理残留）
    killAllSubprocesses()
    stopAllServices() // 2026-08-06 服务生命周期独立：关窗清理服务进程
    getMcpManager().closeAll() // BC-13：MCP 外部进程随应用关闭清理
    void lsp.disconnect() // P1-17：语言服务器同属子进程——原退出路径漏了这一类
    if (process.platform !== 'darwin') app.quit()
  })

  // 2026-08-05 用户反馈 1（服务反复起/端口冲突）：app 退出时清理所有 bash 子进程
  // （模型起的 dev server 是 detached 进程组——exec 时代残留孤儿 → 下次会话端口被占 → 模型反复换端口）
  // ADR-027（Flow 8）：先过退出确认守卫——有未决改动且用户取消时应用要继续运行，
  // 子进程也不能在这一刻被杀（否则「取消关闭」之后搭档的后台服务全没了）。
  app.on('before-quit', (event) => {
    getQuitGuard().onBeforeQuit(event)
    if (event.defaultPrevented) return
    killAllSubprocesses()
    stopAllServices() // 2026-08-06 服务生命周期独立
    getMcpManager().closeAll() // BC-13：MCP 外部进程随应用关闭清理
    void lsp.disconnect() // P1-17：LSP 进程退出清理（原退出无 disconnect——服务器留在后台）
  })

  // 2026-08-05：外部终止（SIGTERM——playwright close/系统关闭）不走 before-quit——兜底清理
  process.on('SIGTERM', () => {
    getLifecycleStore().markCleanExit() // ADR-027：系统终止 = 正常退出（下次启动不自动恢复）
    killAllSubprocesses()
    stopAllServices() // 2026-08-06 服务生命周期独立
    getMcpManager().closeAll()
    void lsp.disconnect() // P1-17：同路径清理语言服务器
    process.exit(0)
  })
}
