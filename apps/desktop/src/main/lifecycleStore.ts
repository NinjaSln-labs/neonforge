// Flow 8 应用生命周期状态（ADR-027）：上次项目 + 崩溃标记（主进程权威、原子写）。
//
// 为什么在主进程：渲染层 localStorage 无法区分「正常关闭」与「崩溃」（页面刷新/重挂载
// 也会跑同样的代码），只有进程退出回调是权威事实。文件损坏/缺失按「首次运行」处理——
// 生命周期只是恢复便利，不得阻断启动。
//
// 崩溃判定：每次进程启动写 running=true；正常退出（before-quit 放行路径）写 running=false。
// 下次启动读到 running=true = 上次没有走正常退出（SIGKILL/崩溃/断电）→ crashed。
// crashed 在本次进程内只取一次（beginRun），后续写入不改变本次会话的判定（StrictMode 双调安全）。
import { existsSync, readFileSync } from 'node:fs'
import { writeJsonAtomic } from './jsonFile.js'

export interface LifecycleState {
  /** 上次进程是否仍在运行（true = 没走正常退出路径） */
  running: boolean
  /** 上次打开的项目根路径（null = 启动页/未打开） */
  lastRoot: string | null
}

export const EMPTY_LIFECYCLE: LifecycleState = { running: false, lastRoot: null }

function parseLifecycle(raw: string | null): LifecycleState {
  if (!raw) return { ...EMPTY_LIFECYCLE }
  try {
    const parsed = JSON.parse(raw) as Partial<LifecycleState> | null
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
      return { ...EMPTY_LIFECYCLE }
    return {
      running: parsed.running === true,
      lastRoot: typeof parsed.lastRoot === 'string' && parsed.lastRoot ? parsed.lastRoot : null,
    }
  } catch {
    return { ...EMPTY_LIFECYCLE }
  }
}

export class LifecycleStore {
  /** 本次进程是否从上一次崩溃中启动（beginRun 时定格；null = 尚未 beginRun） */
  private crashedThisRun: boolean | null = null
  /** 目录存在性校验可注入（单测不碰真实文件系统） */
  constructor(
    private readonly filePath: string,
    private readonly pathExists: (p: string) => boolean = existsSync,
  ) {}

  read(): LifecycleState {
    try {
      return parseLifecycle(existsSync(this.filePath) ? readFileSync(this.filePath, 'utf-8') : null)
    } catch {
      return { ...EMPTY_LIFECYCLE }
    }
  }

  private write(state: LifecycleState): void {
    try {
      writeJsonAtomic(this.filePath, state)
    } catch {
      /* 落盘失败不阻断应用——生命周期是便利能力 */
    }
  }

  /** 进程启动：读旧状态判定崩溃 → 写 running=true。返回本次是否为崩溃后启动。
   *  幂等：同一实例重复调用不再重读文件（StrictMode/重复初始化不会把「崩溃过」读成「没崩溃」）。 */
  beginRun(): boolean {
    if (this.crashedThisRun !== null) return this.crashedThisRun
    const prev = this.read()
    this.crashedThisRun = prev.running
    this.write({ running: true, lastRoot: prev.lastRoot })
    return this.crashedThisRun
  }

  /** 本次进程是否崩溃后启动（未 beginRun 时按文件现读：running=true 即上次异常）。 */
  crashed(): boolean {
    if (this.crashedThisRun !== null) return this.crashedThisRun
    return this.read().running
  }

  /** 正常退出：running=false（lastRoot 保留——下次从启动页仍可手动打开）。 */
  markCleanExit(): void {
    const prev = this.read()
    this.write({ running: false, lastRoot: prev.lastRoot })
  }

  /** 记录当前项目根（null = 回到启动页/未打开项目）。 */
  setLastRoot(root: string | null): void {
    const prev = this.read()
    this.write({
      running: prev.running,
      lastRoot: root && root.length <= 1000 ? root : null,
    })
  }

  /** 启动恢复视图：崩溃后启动且上次项目目录仍存在才返回路径；否则 null（回落启动页）。 */
  status(): { crashed: boolean; lastRoot: string | null } {
    const state = this.read()
    const crashed = this.crashed()
    const root = state.lastRoot
    const usable = root !== null && this.pathExists(root)
    return { crashed, lastRoot: usable ? root : null }
  }
}
