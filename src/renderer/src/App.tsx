import { useCallback, useEffect, useState } from 'react'
import type { ServerStatus, Settings } from '../../shared/dsh'
import './assets/shell.css'

const STATUS_TEXT: Record<string, string> = {
  starting: '正在启动 DSH 服务…',
  ready: 'DSH 服务已就绪，正在加载界面…',
  stopped: 'DSH 服务未运行',
  error: 'DSH 服务启动失败'
}

function App(): React.JSX.Element {
  const [status, setStatus] = useState<ServerStatus | null>(null)
  const [logs, setLogs] = useState<string[]>([])
  const [showSettings, setShowSettings] = useState(false)
  const [settings, setSettings] = useState<Settings>({})
  const [saved, setSaved] = useState(false)

  useEffect(() => {
    let alive = true
    void window.api.dsh.getStatus().then((s) => {
      if (alive) setStatus(s)
    })
    void window.api.dsh.getLog().then((l) => {
      if (alive) setLogs(l)
    })
    void window.api.dsh.getSettings().then((s) => {
      if (alive) setSettings(s)
    })
    const offStatus = window.api.dsh.onStatus((s) => {
      if (alive) setStatus(s)
    })
    const offLog = window.api.dsh.onLog((line) => {
      if (alive) setLogs((prev) => [...prev.slice(-299), line])
    })
    return () => {
      alive = false
      offStatus()
      offLog()
    }
  }, [])

  const retry = useCallback(() => {
    setSaved(false)
    void window.api.dsh.retry().then(setStatus)
  }, [])

  const save = useCallback(() => {
    setSaved(false)
    void window.api.dsh.saveSettings(settings).then((s) => {
      setSettings(s)
      setSaved(true)
    })
  }, [settings])

  const state = status?.state ?? 'starting'

  return (
    <div className="shell">
      <header className="shell-header">
        <span className="dot" data-state={state} />
        <span className="title">DeepSeek Harness</span>
        <span className="status-text">{STATUS_TEXT[state] ?? state}</span>
        {status?.url && <span className="url">{status.url}</span>}
        <div className="spacer" />
        <button className="btn" onClick={() => setShowSettings((v) => !v)}>
          设置
        </button>
        {state === 'error' && (
          <button className="btn primary" onClick={retry}>
            重试
          </button>
        )}
      </header>

      {showSettings && (
        <section className="settings">
          <label>
            dsh 路径（可选）
            <input
              value={settings.dshBin ?? ''}
              onChange={(e) => setSettings({ ...settings, dshBin: e.target.value })}
              placeholder="如 /path/to/@deepseek-ai/dsh/lib/bin.js"
            />
          </label>
          <label>
            探测端口
            <input
              type="number"
              min={0}
              max={65535}
              value={settings.port ?? 3080}
              onChange={(e) => setSettings({ ...settings, port: Number(e.target.value) })}
            />
          </label>
          <label className="check">
            <input
              type="checkbox"
              checked={settings.autoStart !== false}
              onChange={(e) => setSettings({ ...settings, autoStart: e.target.checked })}
            />
            应用启动时自动启动 DSH
          </label>
          <div className="settings-actions">
            <button className="btn primary" onClick={save}>
              保存并重启服务
            </button>
            {saved && <span className="saved">已保存</span>}
          </div>
        </section>
      )}

      <main className="shell-main">
        {state === 'error' ? (
          <div className="error-box">
            <h2>DSH 服务启动失败</h2>
            <p>{status?.error}</p>
          </div>
        ) : (
          <p className="hint">服务就绪后自动切换到 DSH 界面</p>
        )}
        <pre className="log">{logs.join('\n') || '（暂无日志）'}</pre>
      </main>
    </div>
  )
}

export default App
