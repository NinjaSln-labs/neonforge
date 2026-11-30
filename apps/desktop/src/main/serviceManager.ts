// ServiceManager（2026-08-06 设计层升级——用户「白名单匹配不完」+「服务生命周期独立」+「环境单源」）：
// NeonForge 管理开发服务器生命周期——模型用 start-server/check-server/stop-server 工具，
// 不用 bash 起服务（端口冲突/进程残留/超时杀进程）也不用 curl 验证（弹卡）——只读探索走专用工具面，bash 回归「真正执行命令」
// 服务注册表按 rootPath 记忆（端口/PID/URL）——模型不用猜端口（坑 67「帮我打开猜端口」终结）
// 2026-08-06 环境单源（尽调调研 5 源驱动）：spawn 统一走 envManager（node_modules/.bin 入 PATH——任何 npm 工具可跑；
// 显式端口分配替换 --port 0——坑 77 vite 忽略 0；waitForUrl 失败检测——close 无输出=命令失败返回 stderr 错误——不再 port 0 误导）

import { spawn } from 'child_process'
import {
  HOST_RESERVED_PORTS,
  normalizeServerCommand,
  buildSpawnEnv,
  allocatePort,
  releasePort,
  ensureEnvironment,
  getEnvironment,
} from './envManager.js'
import { isKillablePid, killProcessGroupBestEffort } from './processGuard.js'

export interface ServiceEntry {
  rootPath: string
  port: number
  pid: number
  url: string
  startedAt: number
}

// 服务注册表（rootPath → 服务）
const services = new Map<string, ServiceEntry>()

/** 2026-11-30 P1-17：进程存活探测（signal 0 不发信号，只做存在性检查）。 */
function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    // EPERM = 进程存在但无权限（我们在探测自己的子进程，正常不应出现；保守视为存活）
    return (e as NodeJS.ErrnoException).code === 'EPERM'
  }
}
// 所有服务进程（退出清理）
const serviceProcs = new Set<import('child_process').ChildProcess>()

// 解析 vite/构建工具输出里的本地地址
export function parseLocalUrl(text: string): string | null {
  const m = text.match(
    /https?:\/\/localhost:\d+|https?:\/\/127\.0\.0\.1:\d+|Local:\s*http:\/\/[^\s]+/,
  )
  return m ? m[0].replace(/^Local:\s*/, '').trim() : null
}

// 等待子进程输出中的地址（起服务需要时间——最长 15s）
// 2026-08-06 失败检测（用户「所有命令都要能拿到错误返回」）：close 无任何 stdout 输出 = 命令失败（command not found 等）→ 返回 stderr 错误；
// 有输出但未解析到地址 = 服务启动中（不报错）；超时无输出 = 命令失败
// 2026-11-30 全量审计 P1-17：导出供单测直接驱动假子进程（验证监听器在拿到结果后被移除）。
export function waitForUrl(
  child: import('child_process').ChildProcess,
  timeoutMs = 15000,
): Promise<{ url: string | null; error?: string }> {
  return new Promise((resolve) => {
    let buf = ''
    let errBuf = ''
    let done = false
    // 2026-11-30 全量审计 P1-17：拿到结果后**移除 data 监听器**。
    // 原实现只 clearTimeout，监听一直挂着：dev server 长驻且持续输出 → buf 无限增长
    // （主进程内存泄漏），每次输出还白跑一次正则。统一在 finish 里 detach，覆盖所有出口。
    const onStdout = (d: Buffer) => {
      if (done) return
      buf += d.toString()
      const url = parseLocalUrl(buf)
      if (url) finish(url)
    }
    const onStderr = (d: Buffer) => {
      if (done) return
      errBuf += d.toString()
    }
    let timer: NodeJS.Timeout | undefined
    const detach = () => {
      if (timer) clearTimeout(timer)
      timer = undefined
      child.stdout?.off('data', onStdout)
      child.stderr?.off('data', onStderr)
    }
    const finish = (url: string | null, error?: string) => {
      if (done) return
      done = true
      detach()
      resolve({ url, error })
    }
    timer = setTimeout(() => {
      if (!buf && !errBuf)
        finish(
          null,
          '命令启动超时（15s 无输出）——检查命令是否存在或环境未就绪（可用 check-capability 检测）',
        )
      else finish(null)
    }, timeoutMs)
    child.stdout?.on('data', onStdout)
    child.stderr?.on('data', onStderr)
    child.on('close', () => {
      if (!buf) {
        const err =
          errBuf.trim() ||
          '命令执行失败（无输出）——检查命令是否存在（如 vite 需先 npm install）或环境是否就绪'
        finish(null, err)
      } else {
        finish(null)
      }
    })
  })
}

// 服务类命令白名单（设计层：不是命令字符串匹配——是「命令选择」；模型不能任意命令起服务）
const SERVER_COMMAND_WHITELIST: Array<{ test: (c: string) => boolean; label: string }> = [
  // 2026-12-01 审计 P2：`npx vite build` 会被 `/^npx vite/` 放进来当服务启动——
  // 一次性构建命令被 startServer 接管后 waitForUrl 空等 15s 再报启动超时。
  { test: (c) => /^npx vite(?!\s+(build|test|bench|optimize)\b)/.test(c), label: 'npx vite' },
  { test: (c) => /^vite( |$)/.test(c) && !VITE_ONE_SHOT_RE.test(c), label: 'vite' },
  {
    test: (c) => /^npm run (dev|start|serve|preview)/.test(c),
    label: 'npm run dev/start/serve/preview',
  },
  { test: (c) => /^pnpm (run )?(dev|start|serve|preview)/.test(c), label: 'pnpm dev' },
  { test: (c) => /^yarn (dev|start|serve|preview)/.test(c), label: 'yarn dev' },
  { test: (c) => /^node .*(server|listen)/.test(c), label: 'node server' },
]

// 2026-11-30 全量审计 P0-2：**shell 元字符一律拒绝**。
// 原实现是纯前缀正则（`/^npx vite/`）而 spawn 用 `shell: true`，于是
// `npx vite; touch /tmp/PWNED` 通过白名单并在 shell 里执行——该工具 requiresApproval:false，
// 整条路径零授权。本机实测 5 例中 4 例绕过（`;` / `&&` / `|` / `node …; …`）。
// 判定放在白名单**之前**：任何组合形态都不是「单一服务命令」，无需再看前缀。
const SHELL_METACHAR_RE = /[;&|<>`$(){}\n\r\\]/

export function isServerCommand(cmd: string): boolean {
  const c = cmd.trim()
  if (!c) return false
  // 元字符 / 反斜杠转义 / 命令替换 → 不是单一服务命令（fail-closed）
  if (SHELL_METACHAR_RE.test(c)) return false
  return SERVER_COMMAND_WHITELIST.some((s) => s.test(c))
}

// 2026-08-07 T3（regex-todo）：DEV_SERVER_RE/INSTALL_RE 从 tools.ts 移入——命令类型识别单源（服务命令判定一处）
// 分工：isServerCommand = 严格白名单（start-server 工具命令选择——锚定开头）；isServerLikeCommand = 宽松检测
// （bash 超时/端口保护/ServiceState——命令可能在 shell 复合串中，非锚定——行为与原 DEV_SERVER_RE 完全一致）
// #6 真机 2026-08-30（P1-2）：补 python/php/http-server——真机 `nohup python3 -m http.server 5190`
// 未被识别为服务命令 → 30s 普通超时杀进程组 → 服务死（用户浏览器无法访问——取证 P1-2）
const SERVER_CMD_LOOSE_RE =
  /(npm|pnpm|yarn) run (dev|start|serve|preview)|vite( |$)|next dev|react-scripts start|node .*(server|listen)|python[0-9.]* -m http\.server|\bhttp-server( |$)|php -S |ruby -run -e httpd/
// 2026-12-01 审计 P2：`vite build` / `vite test` 是一次性命令，不是开发服务器。
// 宽松正则原样匹配 `vite( |$)` 会把它们当服务：bash 超时不杀进程（进程被当成
// 长驻服务一直挂着）、端口保护被误触发。服务形态只有「裸 vite」或 `vite --…` / `vite preview`。
const VITE_ONE_SHOT_RE = /\bvite\s+(build|test|bench|optimize)\b/
export function isServerLikeCommand(cmd: string): boolean {
  if (VITE_ONE_SHOT_RE.test(cmd)) return false
  return SERVER_CMD_LOOSE_RE.test(cmd)
}

const INSTALL_CMD_RE =
  /(npm|pnpm|yarn|bun) (i|install|add)( |$)|pip install|go mod download|brew install/
export function isInstallCommand(cmd: string): boolean {
  return INSTALL_CMD_RE.test(cmd)
}

// 2026-11-30 全量审计 P1-17：**在途启动登记**。
// 原实现「服务启动中（未确认地址）」直接返回并把 child 留在 serviceProcs；
// 进程随后退出（输出格式不认识 → 15s 后 close）时 services 里 url='' 的条目会让
// check-server 永远报「启动中」。登记在途启动，退出路径可一并取消。
const inflightStarts = new Map<string, import('child_process').ChildProcess>()

/** 中止所有在途启动（app 退出路径）：杀掉进程，让挂起的 waitForUrl 立刻结束。 */
export function abortInflightStarts(): void {
  for (const child of inflightStarts.values()) {
    killProcessGroupBestEffort(child.pid)
    try {
      child.kill('SIGKILL')
    } catch {
      /* 已退出 */
    }
  }
  inflightStarts.clear()
}

// 启动开发服务器（rootPath 已有服务 → 直接返回；否则起进程并等地址）
// 2026-12-01 审计 P2：同一 rootPath 的并发启动被串行化。原实现在「检查 services 表」
// 与「写入 services 表」之间隔着可能长达 30s 的 `waitForUrl`——两次调用各起一个进程，
// 后写的覆盖先写的：前者变成无人引用的孤儿进程（端口也和 allocatePort 的登记对不上）。
// 现在第二个调用复用在途的启动 Promise，得到与第一个调用相同的结果。
const startingServers = new Map<string, Promise<StartServerResult>>()

export type StartServerResult =
  { ok: true; data: { url: string; port: number } } | { ok: false; error: string }

export function startServer(rootPath: string, command?: string): Promise<StartServerResult> {
  const inflight = startingServers.get(rootPath)
  if (inflight) return inflight
  const p = doStartServer(rootPath, command).finally(() => {
    startingServers.delete(rootPath)
  })
  startingServers.set(rootPath, p)
  return p
}

async function doStartServer(rootPath: string, command?: string): Promise<StartServerResult> {
  const existing = services.get(rootPath)
  if (existing) {
    // 2026-11-30 全量审计 P1-17：**先确认进程还活着**再复用地址。
    // 原实现直接返回旧地址：dev server 崩溃后 start-server 仍报「已在运行」并给出
    // 一个不通的 URL，而 check-server 又报 false——两个工具互相矛盾，模型无所适从。
    if (isKillablePid(existing.pid) && isProcessAlive(existing.pid)) {
      return { ok: true, data: { url: existing.url, port: existing.port } }
    }
    // 进程已死 → 清掉陈旧条目与端口登记，按下文重新启动
    services.delete(rootPath)
    releasePort(rootPath)
  }
  const rawCmd = (command ?? 'npx vite').trim()
  if (!isServerCommand(rawCmd)) {
    return {
      ok: false,
      error: `start-server 只支持服务类命令（npx vite / npm run dev 等）——不支持「${rawCmd}」`,
    }
  }
  // 2026-08-06 环境单源：分配显式端口（避开宿主保留 + 已用）→ normalize 注入（--port 0 替换为显式——坑 77 vite 忽略 0）
  const port = allocatePort(rootPath)
  const cmd = normalizeServerCommand(rawCmd, port)
  try {
    // 环境注入：node_modules/.bin 入 PATH——`vite`（不带 npx）也能找到（通用——非 vite 特判）
    const env = buildSpawnEnv(rootPath, process.env)
    const child = spawn(cmd, {
      cwd: rootPath,
      shell: true,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env,
    })
    serviceProcs.add(child)
    // 2026-11-30 全量审计 P1-17：登记在途启动——退出路径可一并清理（完成后注销）。
    inflightStarts.set(rootPath, child)
    // 与 inflight 生命周期绑定：spawn 结束（自然退出/被杀）即注销
    child.once('exit', () => {
      if (inflightStarts.get(rootPath) === child) inflightStarts.delete(rootPath)
    })
    const { url, error } = await waitForUrl(child)
    if (inflightStarts.get(rootPath) === child) inflightStarts.delete(rootPath)
    if (error) {
      // 2026-08-06 失败检测：命令失败（command not found 等）→ 明确错误 + 释放端口（不再 port 0 误导）
      // 2026-11-17 审查修复：spawn 失败时 child.pid 可能 undefined——不得 kill(-0)（会命中当前进程组）
      killProcessGroupBestEffort(child.pid)
      try {
        child.kill('SIGKILL')
      } catch {
        /* 已退出 */
      }
      serviceProcs.delete(child)
      releasePort(rootPath)
      return {
        ok: false,
        error: `start-server: ${error}（已分配端口 ${port}）——可用 check-capability 检测环境后重试`,
      }
    }
    if (!url) {
      // 有输出但没解析到地址（输出慢/格式不同）→ 不杀进程（服务可能正在起），返回启动中——模型用 check-server 确认
      services.set(rootPath, {
        rootPath,
        port,
        pid: child.pid ?? 0,
        url: '',
        startedAt: Date.now(),
      })
      return { ok: true, data: { url: '', port } }
    }
    const actualPort = Number(url.match(/:(\d+)/)?.[1] ?? 0)
    // 宿主端口保护机制化：结果端口 ∈ 保留集（npm run dev 等无法强制端口的脚本可能落 5173）→ 拒绝占用 + 杀进程
    if (HOST_RESERVED_PORTS.has(actualPort)) {
      // 2026-11-17 审查修复：同上——无有效 pid 时只杀 child，不发 kill(-0)
      killProcessGroupBestEffort(child.pid)
      try {
        child.kill('SIGKILL')
      } catch {
        /* 已退出 */
      }
      serviceProcs.delete(child)
      releasePort(rootPath)
      return {
        ok: false,
        error: `start-server: 服务落到了宿主保留端口 ${actualPort}（NeonForge 自己用）——已停止；已换显式端口请用 vite 类命令`,
      }
    }
    services.set(rootPath, {
      rootPath,
      port: actualPort,
      pid: child.pid ?? 0,
      url,
      startedAt: Date.now(),
    })
    // 环境 Registry 记录实际端口（后续 check-capability/端口复用一致）
    const regEnv = getEnvironment(rootPath)
    if (regEnv) {
      regEnv.servicePort = actualPort
    }
    return { ok: true, data: { url, port: actualPort } }
  } catch (e) {
    releasePort(rootPath)
    return { ok: false, error: `启动服务失败: ${e instanceof Error ? e.message : String(e)}` }
  }
}

// 检查服务状态（fetch 本地探测——应用内部，非 bash curl）
export async function checkServer(
  rootPath: string,
): Promise<
  | { ok: true; data: { running: boolean; url?: string; port?: number; note?: string } }
  | { ok: false; error: string }
> {
  const s = services.get(rootPath)
  if (!s) {
    return {
      ok: true,
      data: {
        running: false,
        note: '没有启动过的开发服务器——用 start-server 启动（先 check-capability 确认环境）',
      },
    }
  }
  if (!s.url) {
    // 2026-11-30 全量审计 P1-17：先确认进程仍在，否则「启动中」永远不会结束。
    // 原实现无论进程死活都报「服务启动中（未确认地址）——稍后再查」——
    // 服务进程失败退出后，模型会无限轮询一个不存在的启动过程。
    if (!(isKillablePid(s.pid) && isProcessAlive(s.pid))) {
      services.delete(rootPath)
      releasePort(rootPath)
      return {
        ok: true,
        data: { running: false, note: '服务进程已退出（启动未完成）——用 start-server 重新启动' },
      }
    }
    return {
      ok: true,
      data: {
        running: false,
        url: s.url,
        port: s.port,
        note: '服务启动中（未确认地址）——稍后再查',
      },
    }
  }
  try {
    const res = await fetch(s.url, { signal: AbortSignal.timeout(3000) })
    const running = res.ok
    return { ok: true, data: { running, url: s.url, port: s.port } }
  } catch {
    return { ok: true, data: { running: false, url: s.url, port: s.port } }
  }
}

// 停止服务（只停自己起的；P0-04：无效 pid 跳过 kill——kill(-0) 会打当前进程组）
export function stopServer(rootPath: string): { ok: true; data: { stopped: boolean } } {
  const s = services.get(rootPath)
  if (!s) return { ok: true, data: { stopped: false } }
  const killable = isKillablePid(s.pid)
  if (killable) {
    try {
      process.kill(-s.pid, 'SIGKILL')
    } catch {
      try {
        process.kill(s.pid, 'SIGKILL')
      } catch {
        /* 已退出 */
      }
    }
  }
  services.delete(rootPath)
  releasePort(rootPath)
  return { ok: true, data: { stopped: killable } }
}

// 退出清理（main.ts before-quit/window-all-closed/SIGTERM 调用）
export function stopAllServices(): void {
  // 2026-11-30 全量审计 P1-17：先取消在途启动（waitForUrl 挂着的进程），
  // 再清理已登记服务——否则启动中的子进程不在任何清理路径上。
  abortInflightStarts()
  for (const p of serviceProcs) {
    if (!isKillablePid(p.pid)) continue // P0-04：不向 -0/0 发信号
    try {
      process.kill(-p.pid, 'SIGKILL')
    } catch {
      try {
        p.kill('SIGKILL')
      } catch {
        /* 已退出 */
      }
    }
  }
  serviceProcs.clear()
  services.clear()
}

// 环境预检（开发阶段环境就绪——check-capability 工具核心）：返回项目环境报告（模型判断环境是否就绪）
export function checkEnvironment(rootPath: string): ReturnType<typeof ensureEnvironment> {
  const env = ensureEnvironment(rootPath)
  return env
}

// 2026-11-30 全量审计 P1-17：测试观测面（只读）——L1 单测验证
// 「已死条目重建 / 在途启动可取消 / 等待器不挂监听」三件事，不引入生产行为。
export const __serviceManagerTestHooks = {
  getEntry: (rootPath: string): ServiceEntry | undefined => services.get(rootPath),
  setEntry: (rootPath: string, e: ServiceEntry): void => {
    services.set(rootPath, e)
  },
  deleteEntry: (rootPath: string): void => {
    services.delete(rootPath)
  },
  inflightCount: (): number => inflightStarts.size,
  procCount: (): number => serviceProcs.size,
}
