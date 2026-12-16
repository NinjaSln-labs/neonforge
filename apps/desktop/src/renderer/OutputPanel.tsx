import { useState } from 'react'
import Editor, { loader } from '@monaco-editor/react'
import * as monaco from 'monaco-editor'
import editorWorker from 'monaco-editor/esm/vs/editor/editor.worker?worker'
import tsWorker from 'monaco-editor/esm/vs/language/typescript/ts.worker?worker'
import FileTree from './FileTree'
import DeliveryPanel from './DeliveryPanel'
import type { DeliveryPackage } from './types'
import { PageGridView, ViewSwitch, type ProjectView } from './PageGridView'

// 2026-08-03 v30 D3：Monaco 本地打包（@monaco-editor/react 默认 CDN 加载——离线空白；改为本地 monaco-editor 包 + vite worker）
// 只读查看器：TS worker 足够；其他语言回退 editor worker
;(
  self as unknown as { MonacoEnvironment: { getWorker: (_: string, label: string) => Worker } }
).MonacoEnvironment = {
  getWorker(_: string, label: string) {
    if (label === 'typescript' || label === 'javascript') return new tsWorker()
    return new editorWorker()
  },
}
loader.config({ monaco })

// 产物区（右）：工程 / 产物 Tabs——工程=文件树；产物=交付包（ticket 05）
export default function OutputPanel({
  rootPath,
  activePath,
  content,
  deliveryPkg,
  sessionId,
  onOpenFile,
  onAdjustProblem,
  onConfirmed,
  onRerun,
  fileTreeRefreshKey,
  onChangeSetChange,
  appliedDiffPaths,
  hasNodeModules,
  packageManager,
}: {
  rootPath: string
  activePath: string | null
  content: string
  deliveryPkg: DeliveryPackage | null
  sessionId?: string
  onOpenFile: (path: string) => void
  onAdjustProblem: () => void
  onConfirmed?: () => void // 2026-08-03 A5：交付包确认关闭 → 上层同步台账
  onRerun: (prompt: string) => void
  fileTreeRefreshKey?: number // 2026-08-04 体验修复：真实文件变更（write/edit）后递增 → 文件树重载（用户只看到 README 根因）
  onChangeSetChange?: () => void // P2 Flow 6：交付包内审核/回滚 → 上层刷新真实 diff 供给与状态栏
  appliedDiffPaths?: string[] // P2 Flow 6：真实 diff 项已在磁盘（回滚入口，不提供重复 apply）
  // ADR-028（Flow 4 S11）：安装预览的环境探测（node_modules 已存在 → 跳过安装）
  hasNodeModules?: boolean
  packageManager?: 'npm' | 'pnpm' | 'yarn'
}) {
  const [tab, setTab] = useState<'project' | 'output'>('project')
  // ADR-029（非技术视图）：工程 Tab 内的代码/页面视图切换（组件态——不持久化）
  const [projectView, setProjectView] = useState<ProjectView>('code')
  // 2026-08-04 UX 修复：文件树折叠真实化（原 onToggle 空函数——折叠按钮可见但无效）
  const [treeCollapsed, setTreeCollapsed] = useState(false)

  return (
    <section className="nf-output">
      <header className="nf-panel__header">
        <div className="nf-tabs">
          <button
            type="button"
            className={`nf-tabs__item${tab === 'project' ? ' nf-tabs__item--active' : ''}`}
            onClick={() => setTab('project')}
          >
            工程
          </button>
          <button
            type="button"
            className={`nf-tabs__item${tab === 'output' ? ' nf-tabs__item--active' : ''}`}
            onClick={() => setTab('output')}
          >
            产物
          </button>
        </div>
        {tab === 'project' ? <ViewSwitch view={projectView} onChange={setProjectView} /> : null}
      </header>
      {/* 双渲染 + 隐藏切换（保持组件状态——打勾/已关闭不因切 Tab 丢失） */}
      {/* 2026-08-04 授权架构重构：工程 tab 内查看文件——点击文件留在工程 tab 右侧看内容（原跳产物区——用户无法看真实文件内容根因） */}
      {/* ADR-029：页面视图在工程 Tab 内替换「文件树 + 查看器」（选中文件后可切回代码视图查看） */}
      {tab === 'project' && projectView === 'pages' ? (
        <div style={{ display: 'flex', flex: 1, minHeight: 0, overflowY: 'auto' }}>
          <PageGridView
            rootPath={rootPath}
            sessionId={sessionId}
            refreshKey={fileTreeRefreshKey}
            onOpenFile={(p) => {
              onOpenFile(p)
              setProjectView('code')
            }}
          />
        </div>
      ) : null}
      <div
        style={{
          display: tab === 'project' && projectView === 'code' ? 'flex' : 'none',
          flex: 1,
          minHeight: 0,
        }}
      >
        <FileTree
          rootPath={rootPath}
          selectedPath={activePath}
          onOpenFile={onOpenFile}
          collapsed={treeCollapsed}
          onToggle={() => setTreeCollapsed((v) => !v)}
          refreshKey={fileTreeRefreshKey}
        />
        {activePath && (
          <div className="nf-project__viewer">
            <Editor
              height="100%"
              path={activePath}
              language="typescript"
              value={content}
              theme="vs-dark"
              options={{ readOnly: true, minimap: { enabled: false }, fontSize: 13 }}
            />
          </div>
        )}
      </div>
      <div
        className="nf-output__body"
        style={{ display: tab === 'output' ? 'flex' : 'none', padding: 0 }}
      >
        {deliveryPkg ? (
          <DeliveryPanel
            pkg={deliveryPkg}
            sessionId={sessionId}
            rootPath={rootPath}
            onAdjust={onAdjustProblem}
            onRerun={onRerun}
            onConfirmed={onConfirmed}
            onChangeSetChange={onChangeSetChange}
            appliedPaths={appliedDiffPaths}
            hasNodeModules={hasNodeModules}
            packageManager={packageManager}
          />
        ) : activePath ? (
          <Editor
            height="100%"
            path={activePath}
            language="typescript"
            value={content}
            theme="vs-dark"
            options={{ readOnly: true, minimap: { enabled: false }, fontSize: 13 }}
          />
        ) : (
          <DeliveryPanel
            pkg={null}
            sessionId={sessionId}
            rootPath={rootPath}
            onAdjust={onAdjustProblem}
            onRerun={onRerun}
            onConfirmed={onConfirmed}
            onChangeSetChange={onChangeSetChange}
            appliedPaths={appliedDiffPaths}
            hasNodeModules={hasNodeModules}
            packageManager={packageManager}
          />
        )}
      </div>
    </section>
  )
}
