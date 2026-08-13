export type ServerState = 'starting' | 'ready' | 'stopped' | 'error'

export interface ServerStatus {
  state: ServerState
  /** 可访问的 DSH 服务地址 */
  url?: string
  /** 启动失败时的错误信息 */
  error?: string
  /** dsh 子进程 pid（复用外部服务时为 undefined） */
  pid?: number
  /** external: 复用了已运行的 DSH；child: 由本应用拉起 */
  source: 'external' | 'child'
  /** 启动尝试次数 */
  attempts: number
}

export interface Settings {
  /** dsh 入口路径覆盖（如 ~/.npm-global/lib/node_modules/@deepseek-ai/dsh/lib/bin.js） */
  dshBin?: string
  /** 探测/兜底端口，默认 3080；实际监听端口由 OS 分配 */
  port?: number
  /** 应用启动时自动启动 DSH，默认 true */
  autoStart?: boolean
}

/** preload 暴露给渲染进程的桥 */
export interface DshBridge {
  getStatus(): Promise<ServerStatus>
  getLog(): Promise<string[]>
  onStatus(cb: (s: ServerStatus) => void): () => void
  onLog(cb: (line: string) => void): () => void
  retry(): Promise<ServerStatus>
  getSettings(): Promise<Settings>
  saveSettings(s: Settings): Promise<Settings>
}
