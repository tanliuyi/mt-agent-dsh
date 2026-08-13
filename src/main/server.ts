import { execSync, spawn } from 'child_process'
import type { ChildProcess } from 'child_process'
import { app } from 'electron'
import { existsSync, readFileSync, rmSync, writeFileSync } from 'fs'
import http from 'http'
import { join } from 'path'
import type { ServerStatus, Settings } from '../shared/dsh'

const DEFAULT_PORT = 3080
const MAX_LOG_LINES = 400
/** dsh 启动后 stdout 打印：dsh web: http://127.0.0.1:<port> */
const URL_RE = /dsh web:\s+(https?:\/\/\S+)/
const START_TIMEOUT = 30_000
const KILL_GRACE_MS = 3_000

export interface ManagerHooks {
  onStatus?: (s: ServerStatus) => void
  onLog?: (line: string) => void
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

function settingsPath(): string {
  return join(app.getPath('userData'), 'settings.json')
}

export function loadSettings(): Settings {
  try {
    return JSON.parse(readFileSync(settingsPath(), 'utf8')) as Settings
  } catch {
    return {}
  }
}

export function saveSettings(s: Settings): void {
  writeFileSync(settingsPath(), JSON.stringify(s, null, 2))
}

function pidFilePath(): string {
  return join(app.getPath('userData'), 'dsh.pid')
}

function readPidFile(): number | null {
  try {
    return Number(readFileSync(pidFilePath(), 'utf8').trim())
  } catch {
    return null
  }
}

function isProcessRunning(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

/** 清理上次异常退出残留的 dsh 子进程（依据 pid 文件 + 命令行校验） */
function killOrphan(): void {
  const pid = readPidFile()
  if (!pid || !isProcessRunning(pid)) {
    try {
      rmSync(pidFilePath(), { force: true })
    } catch {
      /* ignore */
    }
    return
  }
  if (process.platform !== 'win32') {
    try {
      const cmd = execSync(`ps -p ${pid} -o command=`, { encoding: 'utf8', timeout: 5_000 })
      if (!cmd.includes('dsh')) return // pid 已被复用，不是我们的进程
    } catch {
      return
    }
  }
  try {
    process.kill(pid, 'SIGTERM')
  } catch {
    /* ignore */
  }
}

/** 探测指定 URL 是否为可用的 DSH 服务（HTTP 可达 + 页面带 DSH 标识） */
function isDshUp(url: string, timeoutMs = 5_000): Promise<boolean> {
  return new Promise((resolve) => {
    const req = http.get(url, { timeout: timeoutMs }, (res) => {
      let body = ''
      res.setEncoding('utf8')
      res.on('data', (chunk: string) => {
        body += chunk
        if (body.length > 64_000) req.destroy()
      })
      res.on('end', () => {
        resolve(
          res.statusCode !== undefined && res.statusCode < 400 && body.includes('__DSH_BOOT__')
        )
      })
    })
    req.on('timeout', () => req.destroy())
    req.on('error', () => resolve(false))
    req.on('close', () => resolve(false))
  })
}

/**
 * 解析 dsh 入口，按优先级：
 * 1. 设置项 dshBin / 环境变量 DSH_BIN
 * 2. PATH 中的 dsh
 * 3. npm root -g 下的 @deepseek-ai/dsh/lib/bin.js
 * 返回 null 表示全部失败（调用方提示安装）
 */
function resolveDshEntry(override?: string): string | null {
  const candidates: string[] = []
  if (override && existsSync(override)) candidates.push(override)
  if (process.env.DSH_BIN && existsSync(process.env.DSH_BIN)) candidates.push(process.env.DSH_BIN)
  for (const dir of (process.env.PATH ?? '').split(':').filter(Boolean)) {
    const p = join(dir, 'dsh')
    if (existsSync(p)) candidates.push(p)
  }
  try {
    const root = execSync('npm root -g', { encoding: 'utf8', timeout: 10_000 }).trim()
    const p = join(root, '@deepseek-ai', 'dsh', 'lib', 'bin.js')
    if (existsSync(p)) candidates.push(p)
  } catch {
    /* npm 不可用则跳过 */
  }
  for (const c of candidates) {
    if (existsSync(c)) return c
  }
  return null
}

export class ServerManager {
  private child: ChildProcess | null = null
  private status: ServerStatus = { state: 'stopped', source: 'child', attempts: 0 }
  private logBuffer: string[] = []
  private settings: Settings = {}
  private stopRequested = false
  private intentionalKill = false
  private restartTimer: ReturnType<typeof setTimeout> | null = null
  private readonly hooks: ManagerHooks

  constructor(hooks: ManagerHooks = {}) {
    this.hooks = hooks
  }

  /** app ready 后调用：加载设置 + 清理孤儿进程 */
  init(): void {
    this.settings = loadSettings()
    killOrphan()
  }

  getStatus(): ServerStatus {
    return this.status
  }

  getLogTail(n = 200): string[] {
    return this.logBuffer.slice(-n)
  }

  setSettings(s: Settings): void {
    this.settings = { ...this.settings, ...s }
  }

  private setStatus(patch: Partial<ServerStatus>): void {
    this.status = { ...this.status, ...patch }
    this.hooks.onStatus?.(this.status)
  }

  private pushLog(line: string): void {
    this.logBuffer.push(line)
    if (this.logBuffer.length > MAX_LOG_LINES) {
      this.logBuffer.splice(0, this.logBuffer.length - MAX_LOG_LINES)
    }
    this.hooks.onLog?.(line)
  }

  async start(): Promise<ServerStatus> {
    if (this.child && this.child.exitCode === null) return this.status
    this.stopRequested = false
    if (this.restartTimer) {
      clearTimeout(this.restartTimer)
      this.restartTimer = null
    }
    this.setStatus({ state: 'starting', error: undefined, attempts: this.status.attempts + 1 })

    const port =
      this.settings.port && Number.isInteger(this.settings.port) && this.settings.port > 0
        ? this.settings.port
        : DEFAULT_PORT

    try {
      // 1) 复用已运行的 DSH（端口上已有 DSH 服务时不重复拉起）
      const probeUrl = `http://127.0.0.1:${port}`
      if (await isDshUp(probeUrl)) {
        this.pushLog(`[dsh] 检测到 ${probeUrl} 已有 DSH 服务，直接复用`)
        this.setStatus({ state: 'ready', url: probeUrl, source: 'external', pid: undefined })
        return this.status
      }

      // 2) 解析 dsh 入口
      const entry = resolveDshEntry(this.settings.dshBin)
      if (!entry) {
        this.fail(
          '未找到 dsh 命令。请安装：npm install -g @deepseek-ai/dsh，或在设置中指定 dshBin 路径'
        )
        return this.status
      }

      // 3) 首选：--port 0 由 OS 分配端口，从 stdout 解析实际地址（规避端口冲突）
      const url = await this.launch(entry, ['--profile', 'web', '--port', '0'])
      if (url) {
        this.setStatus({ state: 'ready', url, source: 'child', pid: this.child?.pid })
        return this.status
      }

      // 4) 兜底：stdout 格式变化时改用显式端口
      this.pushLog('[dsh] 未从 stdout 解析到服务地址，改用显式端口重试…')
      const url2 = await this.launch(entry, ['--profile', 'web', '--port', String(port)])
      if (url2) {
        this.setStatus({ state: 'ready', url: url2, source: 'child', pid: this.child?.pid })
        return this.status
      }

      this.fail(`DSH 服务启动超时（${Math.round(START_TIMEOUT / 1000)}s），请查看下方日志`)
      return this.status
    } catch (err) {
      this.fail(err instanceof Error ? err.message : String(err))
      return this.status
    }
  }

  /** 拉起一个 dsh 子进程并等待就绪，返回实际服务地址；失败返回 null */
  private async launch(entry: string, args: string[]): Promise<string | null> {
    await this.stopChildOnly()
    let child: ChildProcess
    try {
      if (/\.[cm]?js$/.test(entry)) {
        // JS 入口：用 Electron 自带的 node 运行时启动（ELECTRON_RUN_AS_NODE），打包后同样适用
        child = spawn(process.execPath, [entry, ...args], {
          env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
          stdio: ['ignore', 'pipe', 'pipe']
        })
      } else {
        // 可执行入口（PATH 中的 dsh shim）
        child = spawn(entry, args, { stdio: ['ignore', 'pipe', 'pipe'] })
      }
    } catch (err) {
      this.pushLog(`[dsh] 启动失败: ${err instanceof Error ? err.message : String(err)}`)
      return null
    }
    this.child = child
    try {
      writeFileSync(pidFilePath(), String(child.pid ?? ''))
    } catch {
      /* ignore */
    }

    let urlMatch: string | null = null
    const onData = (buf: Buffer): void => {
      for (const line of buf.toString('utf8').split(/\r?\n/)) {
        if (!line) continue
        this.pushLog(line)
        if (!urlMatch) {
          const m = URL_RE.exec(line)
          if (m) urlMatch = m[1]
        }
      }
    }
    child.stdout?.on('data', onData)
    child.stderr?.on('data', onData)
    child.on('exit', (code, signal) => {
      try {
        rmSync(pidFilePath(), { force: true })
      } catch {
        /* ignore */
      }
      this.child = null
      this.pushLog(`[dsh] 进程退出 code=${code} signal=${signal}`)
      if (this.intentionalKill) {
        this.intentionalKill = false
        return
      }
      if (!this.stopRequested && !this.restartTimer) this.scheduleRestart()
    })

    const deadline = Date.now() + START_TIMEOUT
    while (Date.now() < deadline) {
      if (urlMatch && (await isDshUp(urlMatch))) return urlMatch
      if (child.exitCode !== null) return null
      await sleep(300)
    }
    return urlMatch && (await isDshUp(urlMatch)) ? urlMatch : null
  }

  private scheduleRestart(): void {
    const delay = Math.min(1_000 * 2 ** this.status.attempts, 30_000)
    this.pushLog(`[dsh] ${delay}ms 后自动重启（第 ${this.status.attempts} 次尝试）`)
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null
      void this.start()
    }, delay)
  }

  private fail(error: string): void {
    this.setStatus({ state: 'error', error })
  }

  /** 停止当前子进程（不触发自动重启） */
  private async stopChildOnly(): Promise<void> {
    const c = this.child
    if (!c) return
    if (c.exitCode !== null || c.signalCode !== null) {
      this.child = null
      return
    }
    this.intentionalKill = true
    c.kill('SIGTERM')
    await Promise.race([
      new Promise<void>((res) => c.once('exit', () => res())),
      sleep(KILL_GRACE_MS)
    ])
    if (c.exitCode === null && c.signalCode === null) {
      try {
        c.kill('SIGKILL')
      } catch {
        /* ignore */
      }
    }
    this.child = null
  }

  async stop(): Promise<void> {
    this.stopRequested = true
    if (this.restartTimer) {
      clearTimeout(this.restartTimer)
      this.restartTimer = null
    }
    await this.stopChildOnly()
    try {
      rmSync(pidFilePath(), { force: true })
    } catch {
      /* ignore */
    }
    if (this.status.state !== 'error') this.setStatus({ state: 'stopped' })
  }
}
