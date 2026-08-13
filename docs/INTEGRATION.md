# DeepSeek Harness Desktop UI 集成方案

> 目标：不 fork [deepseek-ai/deepseek-harness](https://github.com/deepseek-ai/deepseek-harness)，
> 仅在本仓库（electron-vite + React + TS 桌面壳）中集成官方 npm 包 @deepseek-ai/dsh，
> 以桌面应用形式展示 DSH Web UI。

## 1. 背景与已验证事实

| 事实 | 验证结果 |
| --- | --- |
| DSH 安装方式 | 全局 npm 包 @deepseek-ai/dsh（当前 v0.1.0-rc.6），包结构 lib/bin.js（bin 入口），非独立可执行文件 |
| Web 服务启动 | dsh --profile web [--host <host>] [--port <port>] |
| 端口策略 | --port 0 可由 OS 分配空闲端口；stdout 打印 dsh web: http://127.0.0.1:<port> |
| 就绪检测 | 对 URL 发起 HTTP 请求返回 200 即就绪（实测约 1s 内） |
| 默认端口 | 3080（不传 --port 时） |
| 二进制解析路径（按优先级） | ① 环境变量 DSH_BIN → ② PATH 中 dsh（实测 ~/.npm-global/bin/dsh）→ ③ npm root -g 下 @deepseek-ai/dsh（实测存在）→ ④ npm exec --yes @deepseek-ai/dsh 兜底（需网络，首次拉包慢） |
| UI 访问方式 | 直接 loadURL 到 DSH 服务；不建议 iframe 嵌入（受 CSP frame-ancestors、键盘快捷键、权限等限制，且破坏 DSH 自身交互） |

## 2. 总体架构

主进程内：
- ServerManager (src/main/server.ts)：
  - 解析 dsh 入口（4 级 fallback）
  - spawn 子进程: node <dsh>/lib/bin.js --profile web --port 0
  - 解析 stdout 得到实际 URL
  - HTTP 轮询就绪（200）
  - 退出清理 / 崩溃重启（退避）
- BrowserWindow (contextIsolation + sandbox)：
  - ① 本地壳页（connecting / error / settings）
  - ② server ready 后 loadURL(DSH URL)
- preload contextBridge 暴露 window.dsh
- Renderer: React 壳页 + IPC 桥

dsh 子进程 (node lib/bin.js --profile web --port <free>)
  ← HTTP → 浏览器窗口加载 DSH UI (127.0.0.1:<port>)

核心思路：桌面壳管理 DSH 子进程生命周期，窗口直接加载 DSH Web UI。
不修改、不 fork DSH 任何代码；DSH 通过 npm 依赖方式升级。

## 3. 模块设计

### 3.1 ServerManager（src/main/server.ts）

职责：解析 dsh → 启动 → 就绪 → 监控 → 清理。

启动流程：
1. 解析 dsh 入口（见 §1 优先级表）；解析失败 → 壳页提示安装指引，提供"重新检测"。
2. 端口策略（推荐）：
   - 先探测配置端口（默认 3080）：若已有 DSH 在跑（HTTP 200）→ 直接复用，不重复 spawn；
   - 否则以 --port 0 spawn，从 stdout 正则 /dsh web: (http:\/\/\S+)/ 解析实际 URL（彻底规避端口冲突）；
   - 若 stdout 解析失败 → 轮询固定端口兜底。
3. 就绪检测：每 300ms 轮询 HTTP GET，超时 30s（首次运行可能需下载/初始化插件，可放宽到 60s）。
4. 记录 pid 到 userData/dsh.pid，防异常退出残留孤儿进程。

生命周期：
- app.on('before-quit') / window-all-closed → 先 SIGTERM，3s 未退再 SIGKILL；
- 子进程意外退出 → 通知壳页显示错误 + 自动重启（指数退避，最多 N 次）；
- 同时监听 SIGINT/SIGTERM/SIGHUP 兜底清理。

### 3.2 窗口与安全（src/main/index.ts）

- BrowserWindow：contextIsolation: true、sandbox: true、nodeIntegration: false（preload 仅用 contextBridge + ipcRenderer，无需 node 能力）；
- setWindowOpenHandler → 一律 shell.openExternal（外链走系统浏览器），返回 deny；
- will-navigate 限制：仅允许本机 DSH origin（http://127.0.0.1:<port> 或 localhost）；
- session.setPermissionRequestHandler 默认拒绝（DSH UI 不需要摄像头/定位等）；
- 启动顺序：先加载本地壳页（React），server ready 后 loadURL(DSH_URL)；失败留在壳页错误态。

### 3.3 本地 React 壳页（现有 scaffold 的用途）

| 页面 | 内容 |
| --- | --- |
| Connecting | 启动中（服务地址、启动日志尾部、进度状态） |
| Error | 失败原因 + 重试 + 查看日志 + 打开设置 |
| Settings | dsh 路径 / 端口 / 是否随应用启动 / 重启服务 |

preload 暴露 window.dsh：
- getStatus(): Promise<{ state: 'starting'|'ready'|'stopped'|'error'; url?: string; error?: string }>
- onStatus(cb): 主进程推送状态
- onLog(cb): 子进程 stdout 尾部
- retry() / getSettings() / saveSettings(s)

IPC 通道：dsh:status、dsh:log、dsh:retry、dsh:settings:get/set。

### 3.4 配置存储

- 位置：app.getPath('userData')/settings.json（无需额外依赖，主进程读写即可）；
- 字段：{ dshBin?: string; port?: number; autoStart?: boolean }。

## 4. 项目改动清单（基于现有 scaffold）

src/
├── main/
│   ├── index.ts          # 窗口 + 生命周期 + IPC 注册（改造）
│   └── server.ts         # 新增：ServerManager（解析/spawn/就绪/清理）
├── preload/
│   ├── index.ts          # 暴露 window.dsh 桥
│   └── index.d.ts        # 桥类型声明
└── renderer/src/
    ├── App.tsx           # 改为壳页路由（connecting/error/settings）
    └── pages/            # 新增：ConnectingPage / ErrorPage / SettingsPage
docs/INTEGRATION.md       # 本文档

## 5. 实施阶段

| 阶段 | 内容 | 验收标准 |
| --- | --- | --- |
| P1 PoC | ServerManager + 直接 loadURL + 退出清理 | npm run dev 打开应用自动拉起 DSH 并显示 UI；退出后无残留 dsh 进程 |
| P2 壳 UI | Connecting/Error/Settings 页 + IPC 桥 | 服务失败可重试；设置可持久化 |
| P3 打包 | electron-builder：@deepseek-ai/dsh 打入 dependencies（非 fork，纯依赖），spawn 改用 ELECTRON_RUN_AS_NODE=1 + process.execPath，离线可用 | 产出 dmg/exe，双击即用，无需预装 Node/npm |
| P4 增强（可选） | 托盘图标/最小化到托盘、多 profile 切换、日志查看器、开机自启 | 按需 |

## 6. 关键风险与对策

| 风险 | 对策 |
| --- | --- |
| DSH 处于 developer preview，API/行为可能 breaking 变化（0.1.0-rc.6） | 以 npm 包版本锁定（^0.1.0-rc.6），升级前在 P1 PoC 回归；ServerManager 对 stdout 格式变化做宽松解析 + 兜底轮询 |
| npx fallback 需要网络且慢 | 仅作为最后兜底；P3 打包后完全离线 |
| 端口冲突 | --port 0 OS 分配 + 已运行复用检测 |
| 残留孤儿进程（崩溃/强杀） | pid 文件 + 启动时清理 + 双保险信号处理 |
| 外链导航逃逸 / 安全风险 | 窗口沙箱化 + 导航白名单 + 权限拒绝 |
| macOS 下窗口全关不退出导致 dsh 常驻 | 显式在 before-quit 杀子进程；或提供"退出"菜单项触发完整退出 |

## 7. 与"不 fork"原则的对照

- DSH 以 npm 依赖引入，版本可升级、可回退，代码零修改；
- 本仓库只负责：进程管理、窗口托管、壳页 UI、打包分发；
- 若需扩展 DSH 能力，走官方插件体系（dsh-plugin topic），而非改源码。


---

## 附：P1 PoC 实施记录（已完成）

**已实现**（2026-08-13，全部验证通过）：
- `src/main/server.ts`：ServerManager —— dsh 入口 4 级解析（DSH_BIN/PATH/npm root -g）、复用检测（HTTP + `__DSH_BOOT__` 页面标识）、`--port 0` + stdout URL 解析（`dsh web: http://...`）、显式端口兜底、30s 就绪轮询、崩溃自动重启（指数退避）、pid 文件 + SIGTERM→SIGKILL 清理、孤儿进程回收
- `src/main/index.ts`：壳页先行 → ready 后 loadURL；`sandbox: true` + `contextIsolation`；导航白名单；外链走系统浏览器；权限默认拒绝；before-quit 双保险退出
- `src/preload/index.ts`：仅带 `?dsh-shell=1` 标记的本地壳页暴露 `window.api.dsh` 桥（DSH 远程页面零暴露）；已去除对 `@electron-toolkit/preload` 的运行时依赖（兼容 sandbox）
- `src/renderer/src/App.tsx` + `assets/shell.css`：壳页（状态灯 / 日志面板 / 设置面板 / 重试）
- `src/shared/dsh.ts`：主进程/preload/渲染进程共享类型

**冒烟测试结果**：
1. 复用路径：端口 3080 已有 DSH（本会话 Web GUI）→ 直接复用，不重复拉起 ✓
2. spawn 路径：探测 3999 失败 → `--port 0` 子进程启动 → stdout 解析出 `http://127.0.0.1:56577` → HTTP 200 ✓
3. 退出清理：关闭应用后子进程终止、端口关闭、pid 文件清除，无残留 ✓
4. `npm run typecheck` / `npm run lint` / `npm run build` 全绿 ✓

**已知取舍**：DSH 页面在壳窗口内直接加载；需要 DSH 的 F12 开发者工具时由 electron-vite 的 watchWindowShortcuts 提供（dev 模式）。
