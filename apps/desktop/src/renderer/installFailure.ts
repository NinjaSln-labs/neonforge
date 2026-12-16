// Flow 4 S12（ADR-028）：安装/启动失败分类——纯映射（L1 可测，不碰 fs/electron）。
//
// 设计原文三分支：安装报错 / 端口占用 / 权限不足。判据来自安装输出与 start-server 返回的错误文本。
// 详情上限：最多保留 12 行 / 4000 字符（UI 不卡死）。
export type InstallFailureKind = 'install-error' | 'port-occupied' | 'permission-denied'

/** 项目包管理器（锁文件探测结果；无锁文件默认 npm） */
export type ProjectPackageManager = 'npm' | 'pnpm' | 'yarn'

export interface InstallFailure {
  kind: InstallFailureKind
  /** 用户能看懂的一句话 */
  message: string
  /** 错误尾部（最多 12 行）——「查看详情」展开用 */
  details: string
  /** 可尝试的下一步按钮（UI 映射为具体动作） */
  actions: Array<'retry' | 'details' | 'skip' | 'change-port'>
}

const MAX_DETAIL_LINES = 12
const MAX_DETAIL_CHARS = 4000

function tailLines(text: string): string {
  const lines = text
    .trim()
    .split('\n')
    .filter((l) => l.trim().length > 0)
  return lines.slice(-MAX_DETAIL_LINES).join('\n').slice(-MAX_DETAIL_CHARS)
}

const PORT_RE = /\bEADDRINUSE\b|address already in use|port \d+ (is )?(already )?in use/i
const PERM_RE =
  /\bEACCES\b|EPERM\b|permission denied|write (access|permission)|no write permission/i

/** 安装/启动失败 → 三分支（ADR-028）。空文本按 install-error（未知错误不猜）。 */
export function classifyInstallFailure(input: { output?: string; error?: string }): InstallFailure {
  const raw = [input.error ?? '', input.output ?? ''].filter(Boolean).join('\n')
  const details = tailLines(raw)
  if (PORT_RE.test(raw)) {
    return {
      kind: 'port-occupied',
      message: '端口被占用——可以换一个端口再启动',
      details,
      actions: ['change-port', 'skip'],
    }
  }
  if (PERM_RE.test(raw)) {
    return {
      kind: 'permission-denied',
      message: '没有写入权限——请检查项目文件夹权限',
      details,
      actions: ['retry', 'details', 'skip'],
    }
  }
  return {
    kind: 'install-error',
    message: '安装/启动出错了——可以重试，或跳过安装仅编辑代码',
    details,
    actions: ['retry', 'details', 'skip'],
  }
}

/** 安装命令（ADR-028 §1）：锁文件探测——无锁文件默认 npm。 */
export function installCommandFor(pm: ProjectPackageManager): string {
  switch (pm) {
    case 'pnpm':
      return 'pnpm install'
    case 'yarn':
      return 'yarn install'
    default:
      return 'npm install'
  }
}
