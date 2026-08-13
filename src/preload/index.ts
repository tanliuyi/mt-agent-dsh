import { contextBridge, ipcRenderer } from 'electron'
import type { IpcRendererEvent } from 'electron'
import type { DshBridge, ServerStatus, Settings } from '../shared/dsh'

// 仅本地壳页（带 dsh-shell 标记）暴露桥；DSH 远程页面零暴露
const isShell = new URLSearchParams(location.search).get('dsh-shell') === '1'

const dsh: DshBridge = {
  getStatus: () => ipcRenderer.invoke('dsh:get-status') as Promise<ServerStatus>,
  getLog: () => ipcRenderer.invoke('dsh:get-log') as Promise<string[]>,
  onStatus: (cb) => {
    const listener = (_e: IpcRendererEvent, s: ServerStatus): void => cb(s)
    ipcRenderer.on('dsh:status', listener)
    return () => {
      ipcRenderer.removeListener('dsh:status', listener)
    }
  },
  onLog: (cb) => {
    const listener = (_e: IpcRendererEvent, line: string): void => cb(line)
    ipcRenderer.on('dsh:log', listener)
    return () => {
      ipcRenderer.removeListener('dsh:log', listener)
    }
  },
  retry: () => ipcRenderer.invoke('dsh:retry') as Promise<ServerStatus>,
  getSettings: () => ipcRenderer.invoke('dsh:settings:get') as Promise<Settings>,
  saveSettings: (s) => ipcRenderer.invoke('dsh:settings:set', s) as Promise<Settings>
}

if (isShell && process.contextIsolated) {
  try {
    contextBridge.exposeInMainWorld('api', { dsh })
  } catch (error) {
    console.error(error)
  }
}
