# 安全说明

AutoReel 是一个 DSH 插件（bundle `@local/auto-reel`），只在本机跑。下面写清它开的路由、
起的进程、碰的文件。

## 本机 HTTP 路由

路由注册在 DSH 自己的 Web 服务上（`/autoreel/*`，默认只听回环），默认不做用户鉴权。
校验集中在 `plugin/index.js` 的 `allowRequest()`，媒体下发在 `plugin/lib/http.js`：

- **Origin**：宿主声明了 origin（`webServer.getOrigin()`）时只认它；没声明时要求 `Origin`
  与 `Host` 自洽、且 `Host` 是回环。`Origin: null`（`file://` 页面、sandboxed iframe）默认 403，
  只有显式打开 `allowFileOrigin` 才放行，且仍拒绝标了 `Sec-Fetch-Site: cross-site` 的请求；
- **Host**：必须是 `localhost` / `127.0.0.1` / `[::1]` / `[::ffff:127.0.0.1]`（或声明 origin 的 host）。
  这一步挡 DNS rebinding：攻击者域名解析到 127.0.0.1 时 `Host` 还是那个域名，直接 403；
- **改状态的方法**：带 body 的 `POST` 必须 `Content-Type: application/json`，否则 415；
  请求体上限 1 MiB。跨站的表单 / `text/plain` 简单请求到不了解析这一步；
- **CORS**：只在通过校验后回填 `Access-Control-Allow-Origin: <origin>` 与 `Vary: Origin`，
  从不放开 `*`；
- **媒体**（`/autoreel/media/...`）：只读。路径解析后必须落在输出目录内（越界 403），后缀限定
  `.mp4` / `.m4v` / `.jpg` / `.jpeg` / `.png` / `.webp`；支持单段 `Range`，带 `ETag`、
  `Cache-Control: no-cache`、`Last-Modified`。

**`allowFileOrigin` 的取舍**：它不看是哪个本地文件，只把 `Origin: null` 从拒绝改成放行。打开后，
本机任意 `file://` 页面都能调 `/autoreel/api/*`，信任边界从「这个 Web origin」放宽成「本机上的
任意本地页面」。默认关闭，只有确实要用 `file://` 打开面板时才开。

**没有额外鉴权**：能访问这个 Web 服务的本机进程都能调 `/autoreel/api/cut` 等接口 —— 与 DSH
自身的信任模型一致（同一台机器、同一个用户）。把 DSH 端口暴露到局域网 / 公网，这些接口会一起暴露。

## 起的子进程

- `process.execPath`（Electron 里是 `electron.exe`，带 `ELECTRON_RUN_AS_NODE=1`）跑包内
  `engine/highlight.mjs --machine`；引擎再起 `ffmpeg` / `ffprobe`（PATH 里的那份）与 `kfocr.exe`
  （包内 `bin/`，开发版是 `kfocr/target/release/`）；
- 取消时 `taskkill /pid <pid> /T /F` 收掉整棵进程树；刻意不做自动超时强杀（与 ACE 反作弊的
  冲突风险，见 CHANGELOG「刻意不做」）；
- `/autoreel/api/health` 探测各起一次 `ffmpeg -version`、`node --version`（结果缓存 30s）；
- 「打开目录」用 `explorer.exe /select,<路径>`（非 Windows 用 `open`）。

全部走 `spawn` / `execFile` 的参数数组，不拼 shell 字符串。

## 读写哪些路径

| 路径 | 权限 | 说明 |
|---|---|---|
| 回放目录（默认 `%USERPROFILE%\Videos\VALORANT`） | 只读 | 只列目录、读文件；不修改、不移动、不删除 |
| 输出目录（仓库 `out/` 或 `%LOCALAPPDATA%\AutoReel\out`） | 写 | 成片 `highlight_reel.mp4` 与侧车 `kills.json` / `poster.jpg`；媒体路由只从这里读 |
| 系统临时目录 `<tmp>/AutoReel/<素材>` | 读写 | 抽帧 PNG、OCR 结果、切片；跑完删除，`--keep-work` 才留 |
| `%LOCALAPPDATA%\AutoReel\settings.json` | 读写 | 面板改的目录与前后秒数；读坏就退回配置默认值 |
| 包内 `bin/kfocr.exe`、`models/` | 只读 | 打包时带上的可执行文件与模型 |

面板 / `/autoreel/api/cut` 可以按请求指定输出目录（要求绝对路径，会被创建），该次运行的媒体就从
这个目录下发；其它路径一律 403。**不联网、不上传任何数据**：没有 HTTP 客户端、没有遥测。

## 第三方组件

见 [`THIRD_PARTY.md`](THIRD_PARTY.md)：Tack 源码快照（MIT OR Apache-2.0）、PP-OCRv6 Small
模型权重（Apache-2.0）。`kfocr.exe` 由这些代码编译，随包分发时一并附带许可与 NOTICE。

## 报告问题

如果发现安全问题，请通过仓库的 Issue 说明复现步骤；不要附上包含个人信息的录像或截图。
