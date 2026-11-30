# AutoReel 插件实现说明

AutoReel 本身是一个能独立跑的引擎（`scripts/highlight.mjs`），插件只做外壳：把「源录像在哪、跑到第几步、
成片怎么播/怎么找」接进 DeepSeek Harness。一个 bundle 包就够，不需要给 Host 打补丁，也不需要自定义
`@Remote` 命名空间。

本文讲**当前实现的设计与契约**（0.3.0，2026-11-30）；接口与配置项的完整清单见 `plugin/docs/DETAIL.md`。
文件名保留 `PLUGIN-PLAN.md`，因为 `plugin/index.js` 有两处注释引用了它。

## 沿革

- 0.1.0 起就是双半 bundle：Host 半 `plugin/index.js`、Client 半 `plugin/client.js`，由 `plugin/cordis.patch.yml`
  插一行进 profile。两半都**不 import 任何 `@deepseek-ai/*` 包**（工具定义是普通对象字面量，Client 只
  `require('react')`），所以没有 peer 依赖。
- 引擎最初是 PowerShell（`highlight.ps1 -Machine`）；判定逻辑后来移植成 JS，用 6 条素材 + 合成用例做金样
  对拍，默认切 JS、PS 作回落。
- **0.3.0 起不再有 PowerShell 引擎，也不再做双引擎对拍**：`scripts/highlight.ps1` 与 `scripts/lib/*.ps1`
  已删除，`highlight.mjs` 是唯一实现，配置里没有 `engine` / `scriptPath` / `pwshPath`；一致性改由
  「同一条素材四份成片 SHA-256 相同」承担。
- 0.2.0 做性能，0.2.1 加海报墙与侧车文件，0.3.0 把媒体改成直连本机 HTTP、海报墙改为就地播放。计划里的
  M0–M3 里程碑、引擎 A/B/C 取舍与风险清单属于过程记录，实施结束后压缩成本节。

## 组成与加载

```
plugin/
├─ package.json + cordis.patch.yml   exports / dsh.bundle.patch / dsh.client；patch 插一行 host plugin
├─ index.js + lib/{engine,http,replays,library}.js   Host 半：工具、作业、路由、媒体、作品库
├─ client.js                        Client 半：工具卡片 + 右侧栏面板 + 海报墙
└─ locale/ + docs/                  插件页文案（meta.*）与 DETAIL.md
```

`package.json` 里起作用的三块：`exports`（`"."` → `index.js`、`"./client"` → `client.js`、`"./locale/*.json"`、
`"./icon"`）；`dsh.bundle.patch` → `./cordis.patch.yml`，装包时由 Loader 合进 profile，patch 里就一行
`insert`：`{ id: auto-reel, name: '@local/auto-reel', config: {} }`；`dsh.client`：
`{ platform: 'web', immediately: true, inject: ['@deepseek-ai/dsh-client-ui-tool'] }`——`client.js` 因此在页面
启动时加载，并拿到工具 UI 的 slot。

Host 半导出 `name`（`'auto-reel'`）、`inject`（`['tools','webServer','jobs']`）与 `apply(ctx, config)`。
`inject` 必须声明，否则 Cordis 取 `ctx.webServer` 时直接抛 `cannot get property "webServer" without inject`，
插件整行激活失败。

`apply` 第一件事是 `resolveConfig(config)`，路径按「配置 → 包内 → 仓库 → 环境变量」降级：`<包>/engine` →
`<repo>/scripts`；`<包>/bin/kfocr.exe` → `<repo>/kfocr/target/release/kfocr.exe`；`<包>/models` 或
`TACK_OCR_MODELS`；Node 默认 `process.execPath`；输出目录先找 `<repo>/out`，打包安装时回落
`%LOCALAPPDATA%\AutoReel\out`。仓库版没有 `engine/`、`bin/`、`models/`，靠这条链回落，所以同一份代码在两
种安装形态下都能跑。包目录经 `realpathSync` 还原：按源码目录 link 安装时模块 URL 落在 profile 的 junction
上，不还原的话这些相对路径会全部落空。

## Host 半

### 工具 `auto_reel`

四个参数：`source`（省略或 `latest` = 回放目录里最新一条 `.DVR`）、`localId`（默认 `auto`）、`roi`（默认
`auto`，按分辨率相对 1440p 等比缩放贴右边缘）、`waitSeconds`（默认 45，夹在 5–600）。`execute` 只做三件
事：解析源录像 → 起作业 → 有界等待。

工具**不声明 `timeoutMs`**，也不阻塞到出片：长回放要跑几分钟，等到结束会撞宿主那边的 tool-call deadline。
统一是「start job → wait ≤ `waitSeconds` → 返回 job id」，模型用 `job_output` 收尾；等待走
`ctx.jobs.wait(id, ms, sessionId, exec.signal)`，取消/超时只是提前返回，作业继续跑。

返回值是纯文本，前几行固定是 `key: value`（`job` / `engine` / `pre/post` / `status` / `progress` /
`source` / `output` / `localId`），后面才是击杀明细与分段表。Client 半用 `field(text, key)` 正则取这几行，
所以这些键名是**两半之间的隐式契约**。

### 作业

`ctx.jobs.start({ kind: 'auto-reel', label, owner, toolCall?, run(job) })`：`owner` 是会话 id，`toolCall`
只在有 `exec.callId` 时带上。`run(job)` 里起进程并返回 `{ cancel, done }`——`cancel` 杀进程树，`done` 解析
成 `JobOutcome`（`{ status: 'completed'|'failed'|'killed', detail?, result }`，`result` 是 `publicRun()` 的 JSON）。

进度两条通道：`job.updateProgress('65% OCR 240/720')` 给 jobs 面板，`job.append(line, { channel: 'log' })`
给流式日志。两者都在子进程 stdout 的 data 监听器里同步调用，所以都包了 try/catch：作业被回收后
`updateProgress` 会抛，那时抛出去是 `uncaughtException`，会带走整个 Host 进程。并发靠 `activeId` 串行
（OCR 与 ffmpeg 都吃满 CPU）：第二个请求抛「已有剪辑任务在跑（<id>：<进度>）」，`/api/cut` 翻译成 409。
`runs` 是 jobId → 记录的 Map，保留最近 30 条、超出后收到 20 条；作业结算后记录不删，卡片和接口还要读结果。

### 路由与安全

全部注册在 `/autoreel` 前缀下，`exact` 与 `prefix` 两种；**prefix 注册值不能带尾斜杠**，因为宿主的匹配是
`pathname === prefix || pathname.startsWith(prefix + '/')`。

| 方法 | 路径 | 注册 | 用途 |
|---|---|---|---|
| GET | `/autoreel/api/health` | exact | 逐项自检，30s 缓存 |
| GET | `/autoreel/api/replays?dir=` | exact | 回放列表（`dir` 可临时覆盖设置里的目录） |
| GET/POST | `/autoreel/api/settings` | exact | 读/写面板设置 |
| POST | `/autoreel/api/pick-dir` | exact | 系统目录对话框（仅 `kind === 'native'`） |
| POST | `/autoreel/api/cut` | exact | 面板直接剪，返回 `202 { id, run }` |
| GET | `/autoreel/api/runs/latest` | exact | 最近一次 run |
| GET/POST | `/autoreel/api/runs/<id>[/cancel]` | prefix | 状态 + 结果；取消 |
| GET | `/autoreel/api/library` | exact | 作品库列表（`items` / `summary` / `hasPartialData`） |
| POST | `/autoreel/api/reveal` | exact | `explorer /select` 打开成片所在目录 |
| GET/HEAD | `/autoreel/media/<素材>/<文件>` | prefix | 成片与封面，支持 `Range` |
| GET/HEAD | `/autoreel/media/run/<id>/highlight_reel.mp4` | prefix | 面板刚剪完、输出目录还没保存时的成片 |

**路由只服务本机**，每个请求先过 `allowRequest()`。带 `Origin` 的请求必须等于宿主声明的 origin
（`ctx.webServer.getOrigin()`）；宿主没声明时退回「Origin 与 Host 自洽且 Host 是回环」，绝不采信请求自带的
Host。`Origin: null`（file:// 页面、sandboxed iframe）默认拒绝，只有 `allowFileOrigin: true` 才放行，且仍拒绝
`sec-fetch-site: cross-site`。Host 必须等于声明 origin 的 host，否则必须是回环地址——这一步专挡 DNS
rebinding。只有通过校验才回填 `Access-Control-Allow-Origin`（+ `Vary: Origin`），`lib/http.js` 里**没有
`Access-Control-Allow-Origin: *`**，否则任意网页都能读素材名、本机 ID 与绝对路径。有 body 的非
GET/HEAD/OPTIONS 必须是 `application/json`，否则 415：跨站的 `text/plain` 简单请求连解析都进不来。

其它越权面由插件自己把关：`resolveWithin()` 把 `<素材>/<文件>` 解析到输出目录内，越界一律 403；媒体后缀白名单
`.mp4 .m4v .jpg .jpeg .png .webp`（海报墙要读封面）；`/api/reveal` 只接受素材名 + basename；`/api/pick-dir`
带 10 分钟 AbortController，页面关掉就中止。

面板可改的六项（`replaysDir` / `sourcePath` / `outputDir` / `pre` / `post` / `speedMode`）落在
`%LOCALAPPDATA%\AutoReel\settings.json`，而不是回写 profile 的 `cordis.patch.yml`——插件是 bundle 插入行，
配置编辑器改不到它。启动时读文件覆盖 config 默认值，保存即时生效；写入前过 `sanitizeSettings()`（只认已知
字段）与 `validateSettings()`（绝对路径、目录存在、`pre`/`post` 0–10）。读坏了退回 config，不影响启动。

### 媒体

50 MB 级 mp4 必须支持 `Range` 才能拖进度条，而 `ctx.webServer` 只给原始 `req`/`res`，所以 `lib/http.js` 自己
实现单段 `Range`：`200`/`206`/`416`、`Accept-Ranges`、`Content-Range`、`ETag`、`Cache-Control: no-cache`，
读流在响应关闭时销毁。`mediaBase(req)` 决定 URL 前缀：优先声明 origin（仅 `http(s)`），否则 Host 是回环时
回填 `http://<host>`——`<video>` 因此直连本机 HTTP，绕开 Electron 自定义协议（`dsh-app://`）不支持 Range
seek 的问题。`publicRun()` 的 `mediaUrl` 用 `run/<id>/highlight_reel.mp4` 形式，因为面板可能拿一个还没保存
的输出目录起任务，按素材名拼会指错目录。

## 与引擎的契约

引擎是 `<node> <script> --source ... --machine`。`--machine` 下 **stdout 只有 `HC <json>` 行**，人读日志全走
stderr。`lib/engine.js` 按行切、剥掉可能的 BOM，`HC ` 开头的交 `JSON.parse` 给回调，其余当日志。事件类型
（`ev` 字段）：

| ev | 字段 | 消费方 |
|---|---|---|
| `media` | `width height fps scale profile roi` | 记录实际 ROI 规格，展示与排障 |
| `stage` | `name pct text` | 阶段切换 |
| `progress` | `pct text` | 百分比 + 文案，喂 `job.updateProgress()` |
| `localId` | `id` | 自动识别出的本机 ID |
| `kills` | `count kills[]{t,text,slot,score}` | 卡片与工具结果 |
| `segments` | `count segments[]{start,end,text}` | 同上 |
| `result` | `output stem duration width height profile scanFps localId kills segments tier maxEngagement sizeMb elapsed` | 收尾，status 置 `completed` |

`result` 是唯一的成功信号：没收到就退出，按最后一条非空日志报 `failed`；被取消记 `killed`。不认识的事件
直接忽略，引擎加新事件不会破坏旧插件。

参数映射在 `buildCommand()`（纯函数，可单测）：`--source --machine --out --scan-fps --chunk-size` 总是传；
`--pre --post --local-id --roi --ocr --work --keep-work --extract --encoder --fast-copy --cut-jobs --ocr-jobs`
只在非默认值时才传，于是命令行里出现的参数就是「真的改过的东西」。`modelsDir` 不占命令行，走子进程环境的
`TACK_OCR_MODELS`（kfocr 只认这个或它自己的 `--models`）。Electron 下 `process.execPath` 是
`DeepSeek Harness.exe`，`childEnv()` 会给非 `node(.exe)` 的可执行文件加 `ELECTRON_RUN_AS_NODE=1`，否则
spawn 出来的是第二份 DSH 应用。

取消只有一条路径：`taskkill /pid <pid> /T /F`（Windows）或 `SIGTERM`。用 `/T` 是因为 `child.kill()` 只杀直接
子进程，ffmpeg / kfocr 会变孤儿继续吃 CPU。**不做自动超时/看门狗**：AutoReel 通常在 Valorant 运行时使用，
自动强杀进程与反作弊存在冲突风险；卡死由用户显式取消（模型侧 `job_kill`、面板「取消」）处理。

## Client 半

`client.js` 是一个自执行模块：

```js
window.__ModuleLoader__.load({
  id: '@local/auto-reel',
  factory (require) {
    const React = require('react')
    return {
      inject: ['slots', 'locale', 'sidebarRightTabs'],
      apply (ctx) { /* locale、两个右栏页签、三个 slot */ }
    }
  }
})
```

`apply` 里每次注册都包在 `ctx.effect(...)` 中，插件行卸载时一起清掉：locale 用
`ctx.locale.register('autoReel', DICT)`（中英文案在同一份 `DICT` 的 `zh`/`en` 下）；右栏页签用
`sidebarRightTabs.register({ id, kind, keepMounted: true, title, guide })` 注册两个——
`@local/auto-reel/panel`（`kind: 'auto-reel'`，设置 + 直接剪）与 `@local/auto-reel/wall`
（`kind: 'auto-reel-wall'`，海报墙）；页面体走 `ctx.slots.inject('sidebar.right.pane.tab', ...)` 按页签 id
注册；工具卡片走 `ctx.slots.inject('tool.call.toolview', ...)`，key 是工具名 `auto_reel`。海报墙那两个注册
额外套了 try/catch：宿主页签契约变了也只是海报墙不出现，不会让 `apply()` 抛错把整个插件带走。

**工具卡片**只做展示：从工具结果文本取 `job` / `output` / `localId` / `kills:` 统计行，有 job id 就每 1500 ms
轮询 `/api/runs/<id>`（无 id 时用 `/api/runs/latest`）。插件重启后 run 记录会 404，卡片标 `missing`，改用
`output` 路径拼 `/autoreel/media/<素材>/highlight_reel.mp4`——至少还能播、能打开目录，不会永远停在
「正在剪辑…」。版式按「长在折叠的已调用工具区」设计：16:9 播放器限宽 480px、击杀两列、按钮放标题行。

**右侧栏面板**编辑的是本地副本（`draft`），可以保存（`POST /api/settings`）也可以直接 `POST /api/cut` 用
当前值跑，不要求先保存。面板发起的 run 没有会话作业 id，进度靠面板自己轮询 `/api/runs/<id>`（1200 ms），
取消走 `POST /api/runs/<id>/cancel`。

**海报墙**只读 `/api/library`：每项带 `mediaUrl`、`posterUrl`、时长/体积/分辨率与
`kills` / `tier` / `tierLabel` / `victims`；没有侧车的老成片 `kills` 是 `null`，界面显示「待分析」而不是
0 杀。播放器在网格里原位展开（`grid-column: 1/-1`），点哪张卡就在哪播。

## 打包与安装

`scripts/build-plugin.ps1` 把 `plugin/` 复制到 `dist/stage/package/`，把仓库 `scripts/` 复制成包内 `engine/`（只留
`highlight.mjs` 与 `lib/{events,proc,roi,round}.mjs`）、`kfocr/target/release/kfocr.exe` 复制成 `bin/`、模型目录
复制成 `models/`，重写 `package.json` 的 `version` / `files`（去掉 `private`），最后 `tar -czf` 出
`dist/auto-reel-0.3.0.tgz`。`-NoModels` 打约 2 MB 的小包，对方得用 `modelsDir` 或 `TACK_OCR_MODELS` 自备模型。

两种安装形态的差别只在 `resolveConfig()` 的第一段：

- **tgz / URL**：包内有 `engine/`、`bin/`、`models/`，装完即用。`plugin_manager` 的 `install_bundle` 接受
  绝对路径、tarball URL 等四类 spec，插件页「添加插件」填同一个地址。
- **源码目录（link）**：`install_bundle D:\AIworks\AutoReel\plugin`，profile 里是指向仓库的 junction，
  `engine/` 不存在，靠 `REPO` 那条回落找 `scripts/`、`kfocr/`、`out/`；源码树没有 `models/`，必须在配置里
  给 `modelsDir`。改 Host 代码要重启 DSH，Client 侧有 HMR 但需要 `pnpm run dev:web` 观察器。

**已知坑**：从 link 安装换成 tgz / URL 时，pnpm 会顺着 junction 把仓库里的 `plugin/` 清空（实测踩过）。
换装前先提交或备份。

## 已知约束

- 只在 Windows 上验证过：`explorer /select`、`%LOCALAPPDATA%`、`taskkill /T`、`.exe` 都与平台相关；其它平台
  只有 `open` 与 `SIGTERM` 的兜底分支。
- 一次只跑一个剪辑任务，面板与工具共用这条串行通道。
- 击杀条固定 3 个槽位（`scripts/lib/roi.mjs`），同屏第 4 条及以后看不到；扩到 5 格会让 OCR 次数 +67%。
- ffmpeg / ffprobe 不随包分发（约 212 MB），必须在 PATH 里；`/autoreel/api/health` 会点名缺哪一项（ffmpeg /
  引擎脚本 / kfocr / node / 模型 `rec.rten` / 回放目录 / 目录选择器）。健康检查是异步探测 + 30s 缓存：它是
  未鉴权的 GET，不能用 `execFileSync` 把宿主事件循环钉住。
- `/health` 的 `version` 由 `plugin/index.js` 运行时读 `plugin/package.json`，发版只改 package.json 一处。
