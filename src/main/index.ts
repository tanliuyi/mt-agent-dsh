import { app, shell, BrowserWindow, ipcMain, session } from 'electron'
import { join } from 'path'
import { electronApp, optimizer, is } from '@electron-toolkit/utils'
import icon from '../../resources/icon.png?asset'
import { ServerManager, loadSettings, saveSettings } from './server'
import type { Settings } from '../shared/dsh'

let mainWindow: BrowserWindow | null = null
let quitting = false
/** 当前窗口已加载的 DSH 地址，避免重复导航 */
let loadedUrl: string | null = null

const manager = new ServerManager({
  onStatus: (s) => {
    console.log('[shell] dsh status:', s.state, s.url ?? '')
    mainWindow?.webContents.send('dsh:status', s)
    // 就绪 → 切换到 DSH 界面；失败/停止 → 回到壳页（错误 + 重试）
    if (s.state === 'ready' && s.url) {
      showDsh(s.url)
    } else if ((s.state === 'error' || s.state === 'stopped') && !quitting) {
      showShell()
    }
  },
  onLog: (line) => mainWindow?.webContents.send('dsh:log', line)
})

function showDsh(url: string): void {
  if (!mainWindow || mainWindow.isDestroyed() || loadedUrl === url) return
  loadedUrl = url
  console.log('[shell] loading DSH UI:', url)
  void mainWindow.loadURL(url)
}

function showShell(): void {
  if (!mainWindow || mainWindow.isDestroyed()) return
  loadedUrl = null
  loadShell(mainWindow)
}

/** 导航白名单：仅允许本地壳页与 DSH 服务自身的导航 */
function isAllowedNavigation(url: string): boolean {
  if (url.startsWith('file://')) return true
  if (
    is.dev &&
    process.env['ELECTRON_RENDERER_URL'] &&
    url.startsWith(process.env['ELECTRON_RENDERER_URL'])
  ) {
    return true
  }
  const st = manager.getStatus()
  return !!st.url && url.startsWith(st.url)
}

function loadShell(win: BrowserWindow): void {
  if (is.dev && process.env['ELECTRON_RENDERER_URL']) {
    win.loadURL(`${process.env['ELECTRON_RENDERER_URL']}?dsh-shell=1`)
  } else {
    win.loadFile(join(__dirname, '../renderer/index.html'), { query: { 'dsh-shell': '1' } })
  }
}

function createWindow(): void {
  const win = new BrowserWindow({
    width: 1200,
    height: 800,
    show: false,
    autoHideMenuBar: true,
    title: 'DeepSeek Harness',
    ...(process.platform === 'linux' ? { icon } : {}),
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      sandbox: true,
      contextIsolation: true
    }
  })

  win.on('ready-to-show', () => win.show())

  win.webContents.setWindowOpenHandler(({ url }) => {
    shell.openExternal(url)
    return { action: 'deny' }
  })

  win.webContents.on('will-navigate', (event, url) => {
    if (!isAllowedNavigation(url)) event.preventDefault()
  })

  if (is.dev) {
    win.webContents.on('console-message', (event) => {
      console.log('[renderer]', event.message)
    })
    win.webContents.on('did-finish-load', () => {
      console.log('[shell] page loaded:', win.webContents.getURL())
    })
  }

  mainWindow = win
  win.on('closed', () => {
    mainWindow = null
  })

  // 先加载本地壳页（connecting / error / settings），DSH 就绪后再切换
  loadedUrl = null
  loadShell(win)
  // 服务可能已就绪（如 macOS activate 重建窗口）：立即切换
  const st = manager.getStatus()
  if (st.state === 'ready' && st.url) showDsh(st.url)
}

function registerIpc(): void {
  ipcMain.handle('dsh:get-status', () => manager.getStatus())
  ipcMain.handle('dsh:get-log', () => manager.getLogTail(300))
  ipcMain.handle('dsh:retry', () => manager.start())
  ipcMain.handle('dsh:settings:get', () => loadSettings())
  ipcMain.handle('dsh:settings:set', (_e, s: Settings) => {
    const merged = { ...loadSettings(), ...(s ?? {}) }
    saveSettings(merged)
    manager.setSettings(merged)
    // 设置变更（端口/路径）后重启服务
    void manager.stop().then(() => manager.start())
    return loadSettings()
  })
}

app.whenReady().then(() => {
  electronApp.setAppUserModelId('com.mt-agent-dsh')

  // 渲染进程一律不授予系统权限
  session.defaultSession.setPermissionRequestHandler((_wc, _permission, callback) =>
    callback(false)
  )

  app.on('browser-window-created', (_, window) => {
    optimizer.watchWindowShortcuts(window)
  })

  registerIpc()
  manager.init()
  createWindow()

  const settings = loadSettings()
  if (settings.autoStart !== false) {
    void manager.start()
  }

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
})

// 退出前确保 dsh 子进程被清理
app.on('before-quit', (event) => {
  if (quitting) return
  quitting = true
  event.preventDefault()
  void manager.stop().finally(() => app.quit())
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})

process.on('SIGINT', () => {
  void manager.stop().finally(() => app.exit(0))
})
process.on('SIGTERM', () => {
  void manager.stop().finally(() => app.exit(0))
})
