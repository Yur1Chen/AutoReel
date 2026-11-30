# AutoReel 插件实现细节

给要改这个插件的人看：0.3.0 的实现事实，不是用法介绍。配置项、路由、默认值都能在 `plugin/`、`scripts/highlight.mjs` 与 `docs/BENCHMARKS.md` 里核对到。

## 插件组成

- Host 半：`plugin/index.js` 是入口（`apply(ctx, config)`），配套 `plugin/lib/engine.js`（命令行/进程/取消）、`lib/http.js`
  （JSON/文本响应、`readJsonBody`、`serveFile` 的 Range/ETag）、`lib/library.js`（作品库扫描，只读，缺封面时补图）、
  `lib/replays.js`（回放目录、`stemOf`、`latestReplay`）。
- Client 半：`plugin/client.js`，一个 `window.__ModuleLoader__.load`，注入 `slots` / `locale` / `sidebarRightTabs`，
  注册右栏页签 `@local/auto-reel/panel`、`@local/auto-reel/wall` 与 `tool.call.toolview` 的 `auto_reel` 卡片；
  界面文案在 `DICT.zh`，`locale/*.json` 只给插件列表元数据。
- 引擎：`scripts/highlight.mjs` 是唯一实现（抽帧 → OCR → 重建击杀 → 切片 → 拼接），只按 `--machine` 契约被调用；0.3.0 起没有 PowerShell 回落，也没有 `engine` / `scriptPath` / `pwshPath` 配置项。
- 装配：`plugin/cordis.patch.yml` 只有 `insert`（`id: auto-reel`、`name: @local/auto-reel`、`config: {}`），默认值全在
  `resolveConfig`；`package.json` 的 `dsh.client` 是 `platform: web`、`immediately: true`、`inject: ['@deepseek-ai/dsh-client-ui-tool']`。
- 判定：本机玩家头像框是淡黄色，框在行首的击杀算本机；killfeed 是队列，复活会让同一文本合法重复，故同文本在不同时间出现算多次击杀。
  ROI 固定 3 个槽位，同屏第 4 条击杀看不到。仅 Windows + NVIDIA 即时回放 + Valorant；一次只跑一个任务（OCR 吃满 CPU）。

## 工具 `auto_reel`

`ctx.tools.register`，`parameters.required` 为空数组，返回单个 text block（`output.schema` 是 string）。

| 参数 | 类型 | 默认 | 说明 |
|---|---|---|---|
| `source` | string | 空 | 回放路径；省略或 `latest` 时先用设置里的 `sourcePath`（存在且是文件），否则取回放目录最新一条（优先 `.DVR`） |
| `localId` | string | `cfg.localId`（`auto`） | 本机 ID；`auto` 从行首黄框推断，样本不足直接报错 |
| `roi` | string | `auto` | `"x,w,h,y1,y2,y3"`（源视频像素）；`auto` 按高度相对 1440p 等比缩放、贴右边缘 |
| `waitSeconds` | number | `cfg.waitSeconds`（45） | 阻塞等待上限，夹到 5–600 |

流程：`resolveSource` 校验源文件 → `startRun` → 有作业 id 且有 `sessionId` 时 `ctx.jobs.wait(id, waitSeconds * 1000, sessionId, exec.signal)`；超时/取消只吞掉异常，作业继续跑。没有作业服务或 `sessionId` 时直接 `await finished`。

返回文本前几行是 `key: value`，卡片按行解析：

```
job: <run id>
engine: js
pre/post: 3.5s / 1.5s
status: running | completed | failed | killed
progress: 42% OCR 300/720
media: 2560x1440 @60fps  profile=ref-1440p  scale=1
localId: <识别出的 ID>
kills: 5  segments: 4  duration: 24.02s  sizeMb: 50.9  elapsed: 23.2s
```

`source`、`output`（有产物时）等行按阶段出现；`profile` 取 `ref-1440p`、`scaled-<宽>x<高>` 或 `explicit`。后面是人读的击杀明细（最多 30 条，超出写「另有 N 条」）与分段；未完成时追加一句用 `job_output` / `job_kill` 收尾的提示。

## 后台作业与取消

- `runs` 是内存 Map，键是 run id；`publicRun` 输出 `id/label/source/stem/engine/pre/post/status/stage/pct/progress/localId/media/kills/segments/output/mediaUrl/error/startedAt/finishedAt/duration/width/height/sizeMb/elapsed/log`（`log` 回最后 12 行，内部最多留 200 行，完成后裁到 80）。
- 超过 30 条时回收到 20 条，跳过 `latestId` 与 `activeId`；插件重启即全丢。
- 同一时刻只允许一个 `activeId`：第二次请求抛「已有剪辑任务在跑（<id>：<进度>）」，工具与面板共用这个限制。
- 有 `sessionId` 时走 `ctx.jobs.start({ kind: 'auto-reel', label, owner, toolCall, run(job) })`；`job.updateProgress` 收 `pct% text`，
  `job.append` 收日志。面板的 `/api/cut` 不传 `sessionId`，id 是 `local-<n>`，没有会话作业，面板每 1.2s 自己轮询（卡片 1.5s）。
- 取消 = 置 `canceled` 并 `pipeline.cancel()`；Windows 上 `taskkill /pid <pid> /T /F` 收整棵进程树，不留 ffmpeg / kfocr 孤儿。
- 刻意没有自动超时/看门狗：AutoReel 常在 Valorant 运行时使用，自动强杀与反作弊冲突，卡死只能显式取消。

## HTTP 路由

全部由 `route('exact' | 'prefix', ...)` 注册，handler 统一先过 `allowRequest`。

| 方法 | 路径 | 作用 |
|---|---|---|
| GET | `/autoreel/api/health` | 自检快照，30s 缓存 |
| GET | `/autoreel/api/replays?dir=` | 列录像；`dir` 必须绝对且存在，否则 400 |
| GET / POST | `/autoreel/api/settings` | 读设置（含 `defaults`、设置文件路径）/ 校验后写设置文件 |
| POST | `/autoreel/api/pick-dir` | 调宿主 `directoryPicker`；只接受 `kind === 'native'`，10 分钟超时 |
| POST | `/autoreel/api/cut` | 面板起任务，202 返回 `{ ok, id, run }`；忙时 409 |
| GET | `/autoreel/api/runs/latest` | 最近一次 run |
| GET | `/autoreel/api/runs/<id>` | 单条 run；无记录 404 |
| POST | `/autoreel/api/runs/<id>/cancel` | 取消；非 running 也回 200 + 当前快照 |
| GET | `/autoreel/api/library` | 作品库：`items` + `summary` + `hasPartialData` |
| POST | `/autoreel/api/reveal` | 兜底打开目录：body `{ stem, file?, id? }`，Windows 用 `explorer.exe /select,` |
| GET | `/autoreel/media/<素材>/<文件>` | 只读媒体（Range/ETag） |
| GET | `/autoreel/media/run/<id>/highlight_reel.mp4` | 按 run 定位成片，输出目录未保存也能播 |

`prefix` 路由用 `routeSuffix` 取 `decodeURIComponent` 后的后缀，编码非法 400。接口没有额外鉴权，只有下面这层同源/回环校验（失败一律 403 纯文本、不带 CORS 头）：

1. 带 `Origin` 时：`null` 只有 `allowFileOrigin: true` 且 `sec-fetch-site` 不是 `cross-site` 才放行；宿主声明了 origin（`ctx.webServer.getOrigin()`）就必须完全相等；没声明时退回「`Origin` 与 `Host` 自洽 + `Host` 是回环」。
2. `Host` 必须是声明的 origin 的 host，否则必须是 `localhost` / `127.0.0.1` / `[::1]` 一类回环，挡 DNS rebinding。
3. 非 GET/HEAD/OPTIONS 且带 body 的请求必须是 `application/json`，否则 415。
4. 通过后才回填 `Access-Control-Allow-Origin`（精确值）与 `Vary: Origin`，不再用 `*`。

## 配置项

写在插件行的 `config` 里，全部可省略；`resolveConfig` 在 `apply` 时只跑一次。

| 名称 | 默认值 | 作用 |
|---|---|---|
| `replaysDir` | `%USERPROFILE%\Videos\VALORANT`（无用户目录时为空串） | 回放目录 |
| `outputDir` | 仓库根 `out/`（存在时），否则 `%LOCALAPPDATA%\AutoReel\out` | 成片根目录 |
| `engineScript` | 包内 `engine/highlight.mjs`（存在时），否则仓库 `scripts/highlight.mjs` | 引擎入口 |
| `nodePath` | `process.execPath` | 跑引擎的可执行文件；Electron 下靠 `ELECTRON_RUN_AS_NODE=1` 当 node 用 |
| `ocrExe` | 包内 `bin/kfocr.exe`（存在时），否则 `kfocr/target/release/kfocr.exe` | OCR 可执行文件 |
| `modelsDir` | `modelsDir` → 环境变量 `TACK_OCR_MODELS` → 包内 `models/`（存在时）→ 空 | OCR 模型目录 |
| `scanFps` | `2` | 扫描帧率，2fps 对应 ±0.5s 时间精度 |
| `chunkSize` | `60` | kfocr 批长，超过 60 明显变慢 |
| `waitSeconds` | `45` | 工具阻塞等待上限 |
| `localId` | `auto` | 默认本机 ID |
| `sourcePath` | 空串 | 指定单个回放；空 = 每次取回放目录最新一条 |
| `pre` | `3.5` | 击杀前秒数，夹到 0–10 |
| `post` | `1.5` | 击杀后秒数，夹到 0–10 |
| `keepWork` | `false` | 保留抽帧/OCR 等中间产物（`--keep-work`） |
| `encoder` | `libx264` | 切片编码器；引擎还接受 `nvenc` / `qsv` / `amf` / `auto` |
| `fastCopy` | `false` | 切片 `-c copy` 无损直剪，段落对齐关键帧、体积约 2× |
| `extract` | `full` | `full` 逐帧精确 / `keyframe` 只解关键帧（GOP ≤0.5s 才生效） |
| `speedMode` | `standard` | `fastCopy === true`、`extract === 'keyframe'` 或显式 `fast` 时为 `fast` |
| `ocrJobs` | `0` | 并发 kfocr 分块进程数，0 = auto（核数/4，最多 4） |
| `cutJobs` | `1` | 切片并发数 |
| `allowFileOrigin` | `false` | 放行 `Origin: null` 的 file:// 页面 |

面板保存的是 `%LOCALAPPDATA%\AutoReel\settings.json`，只允许 `replaysDir` / `sourcePath` / `outputDir` / `pre` / `post` /
`speedMode` 六个字段，启动时覆盖配置默认值，保存后立即改内存生效（不重启插件）。其余项只认 `config`，改完要重载插件。

## 媒体与侧车

每个 `out/<素材名>/` 目录三件套（素材名 = 文件名去掉 `Valorant ` 前缀与 `.DVR` 后缀，见 `stemOf`）：

| 文件 | 内容 |
|---|---|
| `highlight_reel.mp4` | 成片 |
| `kills.json` | 侧车：`version`、`generatedAt`、`source`、`profile`、`width/height/fps`、`scan_fps`、`pre/post`、`localId`、`roi{x,w,h,slots}`、`tier`、`maxEngagement`、`kills[]{t,timeInReel,victim,text,slot,score,segment,timeInSegment}`、`segments[]{index,start,end,duration,offsetInReel,kills,text}`、`reel{file,duration,sizeMb,width,height,fps}` |
| `poster.jpg` | 封面，960 宽，取最高连杀段里的击杀瞬间；失败不影响成片 |

`tier` 按单段交战击杀数算：≥5 `ace`、4 `4k`、3 `3k`、2 `2k`，不足 2 为 `null`；手工变体（`highlight_reel_ACE.mp4` 等）只进作品库、不套主成片的侧车，缺封面时 `ensurePoster` 按 45% 处（夹到 0.3–3.4s）补一张并缓存。

- `mediaBase(req)` 先取宿主声明的 http(s) origin，没有再按请求的回环 `Host` 拼 `http://<host>`，都不行返回空串；`mediaUrl` 由 Host 拼上它，绕开 Electron 自定义协议（`dsh-app://`）下 `<video>` 拖不动进度的问题，`posterUrl` 保持相对路径。
- `resolveWithin` 用 `path.resolve` + 前缀比较做词法越界校验，越界 403；媒体扩展名白名单是 `.mp4 .m4v .jpg .jpeg .png .webp`；它不追 `realpath`，输出目录里的联接/符号链接仍可能指向外部。
- `serveFile` 单段 `Range` 回 206，非法 Range 416；带 `ETag`（`"<size>-<mtimeMs>"`）、`Last-Modified`、`Accept-Ranges: bytes`、`Cache-Control: no-cache`，读流随响应关闭销毁；JSON/文本响应是 `Cache-Control: no-store`。

## 右栏面板与海报墙

设置面板（页签 `AutoReel`，`keepMounted`）：

| 控件 | 行为 |
|---|---|
| 回放目录 / 输出目录 | 输入框 + 「浏览…」（`/api/pick-dir`）；回放目录旁有重新扫描，改完按新目录即时拉 `/api/replays` |
| 回放文件 | 下拉：「最新一条」+ 目录内录像按 mtime 倒序；已保存但不在当前目录的显示「（不在当前目录）」 |
| 快捷预设 / 击杀前后 | 紧凑连杀 2/1、标准高光 3.5/1.5、完整铺垫 5/2；`pre`/`post` 0–10、步长 0.5，只读展示「合并阈值 = 单次高光总时长 = pre + post」 |
| 剪辑速度 | `standard` / `fast`；`fast` 固定 `fastCopy` + `extract: keyframe`，面板不改 `encoder` |
| 保存设置 | `POST /api/settings`；读不到设置时锁表单，避免用空值覆盖 |
| 剪这条回放 | `POST /api/cut`，用面板当前值，不要求先保存；改过目录且旧 `sourcePath` 不在新目录时拒绝 |
| 进度 / 取消 | 轮询 `/api/runs/<id>`（1.2s）；取消走 `POST /api/runs/<id>/cancel` |

面板与工具卡片打开目录都先走 DSH 的 `open-in-app`（`GET /open-in-app/apps` → `POST /open-in-app/open`，`app` 取 `explorer` / `finder` / `filemanager`），失败才退回 `/api/reveal`。主题存 `localStorage` 的 `autoreel.panel.theme`（默认浅色）。

海报墙（页签「海报墙」，数据来自 `/api/library`）：

- 每项带 `mediaUrl`、`posterUrl`、`kills`、`segments`、`tier`、`tierLabel`、`localId`、`victims`、`killEvents`、`segmentList`、`variant`、`resolution`、`sizeMb`、`duration`、`mtime`；没有可用侧车的成片 `kills` 为 `null`，显示「待分析」而不是 0 杀。
- 搜索覆盖素材名 / 变体 / `localId` / 受害者；筛选「全部 / 5 杀+ / 4 杀 / ≤3 杀 / 收藏」；排序「最新 / 最长 / 杀数」；网格 1/2/3 列（容器 ≥440px、≥860px），另有列表视图；收藏存 `localStorage` 的 `autoreel.wall.favs`。
- 播放器就地展开：`.arw-stage` 用 `grid-column: 1 / -1` 占满整行并替换那张卡，没有卡片选中态（展开即选中），展开后 `scrollIntoView`；`video` 用 `mediaUrl` + `poster`、`autoplay`、`controls`。击杀打点跳 `timeInReel - 1.5`，`readyState < 1` 时先挂一次 `loadedmetadata`、`load()` 再 seek。

## 健康检查

`GET /autoreel/api/health` 并发探测，任何一项失败 `ok` 即为 `false`，原始结果在 `checks` 里，响应缓存 30s：

- `ffmpeg`：`ffmpeg -version` 能跑；`script` / `ocr`：`engineScript` / `ocrExe` 是文件。
- `node`：`nodePath --version`（不是 `node.exe` 时带 `ELECTRON_RUN_AS_NODE=1`）；`models`：`<modelsDir>/rec.rten` 是文件，没配 `modelsDir` 则报「未配置」。
- `replaysDir`：目录存在；`directoryPicker`：`ctx.get('directoryPicker').capability()` 有值，顺带回 `kind`。

探测用异步 `execFile`、5s 超时，不钉住宿主事件循环。响应另带 `plugin`、`engine: 'node highlight.mjs --machine'`、`settings`、`config` 子集与 `version`；`version` 由 `index.js` 运行时直接读 `plugin/package.json`，发版只改 package.json 一处。

## 错误与取消的约定

- 面向用户的错误一律中文短句 `throw`；路由转成 `{ ok: false, error }`（参数 400、忙 409、内部 500），文件/媒体类用纯文本 404/403。
- 引擎退出码非 0：`status: failed`，`error` 取 spawn 错误的 message 或 `引擎退出码 <code>：<最后一行非空日志>`，`progress` 同步成这条。
- 取消：`status: killed`、`progress: 已取消`、`error: null`；取消幂等，非 running 的 run 也回 200 + 当前快照。
- 入参校验都在起进程前完成（源文件不存在、目录非绝对路径、`pre/post` 越界），不占用 `activeId`；起了进程却没产物才算失败。
- run 记录只在内存：插件重启后 `/runs/<id>` 返回 404，工具卡片改用结果里的 `output` 兜底，`/api/library` 仍能列磁盘上的历史成片。
