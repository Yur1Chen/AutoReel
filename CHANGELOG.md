# 更新日志

版本号跟随插件包（`plugin/package.json`）；命令行引擎与 `kfocr` 随包一起发，不单独版本化。

## 0.4.0 — 2026-12-29

引入击杀条「先切后识」与结构化 OCR 通道、严格双边金框判定、默认 2× 上采样提速与 `hybrid`
粗精两阶段抽帧；同步补齐原子落盘、并发作品库、安全与前端交互修复，并新增 Rust/JS 回归测试。
同一条金样素材（`2026.11.30 - 22.54.29.03.DVR.mp4`）在 `full`、`hybrid` 与 `--no-crop`
三种模式下成片 SHA-256 均保持 `8DC3DE69EA41`，与 0.3.2 逐字节一致。

### OCR 与事件判定

- **击杀条先切后识**（`cb4336e`）：`kfocr` 拆分 `killer` 与 `victim` 两段分别识别，从源头避免枪械图标粘连；`scripts/highlight.mjs` 接通 `--no-crop` 与 `[crop]` 统计汇总。
- **结构化 `S\t` 通道与双边黄框判据**：`kfocr` 新增 `--structured` 输出 `S\t<team>\t<yellow_border:0|1>\t<killer>\t<victim>`（帧间去重同步缓存并回放）；`self_yellow_border` 要求左侧为我方阵营色、存在竖向黄框边，且其左侧头像框区间内上下边缘同时命中黄框，从根源免疫敌方金发头像（BUG #4）与暖色背景分散噪点；同时修复 `has_yellow_bar` 在单侧暖黄时误回退 `NarrowWindow` 的问题。
- **混合 ID 保护与杂字清洗**：`scripts/lib/events.mjs` 新增 `cleanKillerText` 与 `matchSelfKillRow`；`autoLocalId` 结构化直投采用 raw / clean 双轨计票，既能合并 `6薛之谦` / `PA薛之谦` 等随机杂字前缀，又能保全 `S1小王` / `DJ阿强` 等真实混合 ID；`dropUnmarkedHits` 优先认可结构化 `team` / `yellowBar`。
- **上采样倍率可控**：`third_party/tack-ocr` 新增 `recognize_bgra_with_upscale`（带倍率校验与 `checked_mul`）；`kfocr` 新增 `--upscale <0|2|3|4>`，`crop_mode` 默认 `2`（空 `TACK_OCR_UPSCALE` 视作未设置），`--no-crop` 保持原有默认兼容。

### 性能与可靠性

- **`--extract hybrid` 粗精两阶段抽帧**：先用 `keyframe`（自动硬解）粗扫定位非敌方活跃窗口（非对称前扩 `[-5s, +2s]`），再仅对活跃窗口用 `-ss ... -i ... -t ...` 软解精扫；GOP 不符、无时长且窗口过多、活跃占比 ≥75% 或精扫异常时自动回退 `full`；无候选时直接报错提示未检测到本机击杀。
- **跨文件原子提交与临时目录清理**：`highlight.mjs` 在 `outDir` 内将 `concat`、`ffprobe`、`kills.json`、`poster.jpg` 全部基于 `.tmp` 准备完毕后再集中 `rename` 提交；启动时异步容错清扫 `os.tmpdir()` 下超过 24 小时的遗留 `hc-capture-*` 与 `AutoReel/*`（Windows 小写比较、`lstat` 跳过符号链接）。
- **并发作品库与 LRU 缓存**：`plugin/lib/library.js` 将 `probeCache` 升级为 500 条 LRU（失败结果不入缓存），`ensurePoster` 增加 `posterInFlight` 去重与随机 `.poster.*.tmp.jpg` 原子替换，目录扫描改为有界并发（默认 4）并稳定二级排序，返回 `posterMtime`。

### 安全与前端修复

- **修复 DNS Rebinding 无 `Origin` 绕过**：`plugin/index.js` 将 `allowRequest()` 中的 `Host` 校验提到 `if (origin !== undefined)` 之外，所有请求均强制校验 `Host`。
- **取消任务安全隔离与竞态修复**：`launch()` 为每次运行分配安全清洗后的独立 `workDir`（校验严格位于 `os.tmpdir()/AutoReel` 内），取消收尾时先校验边界并重试删除再释放 `activeId`；`/autoreel/api/cut` 将 `activeId` 忙检查提到 `try` 最顶部；`saveStoredSettings` 增加临时文件随机后缀与 Windows `renameSync` 重试；`posterUrl` 追加 `?v=<posterMtime>` 防缓存。
- **前端面板与海报墙修复**：`plugin/client.js` 修复滑块 `0s` 被夹成 `0.5s` 与 `post` 回落值错误；结果预览 `<video>` 改用后端本机 HTTP origin `run.mediaUrl`；提取 `victimText`、`killTimeInReel`（`0.01s` 容差并过滤空值）与 `useVideoSeek`（单一 `loadedmetadata` 监听，防止连点叠监听与反复 `load()`），面板击杀明细支持剥除本机 ID 并点击跳播。

### 测试与 CI

- `kfocr` 新增 10 条单元测试，`third_party/tack-ocr` 新增 `upscale` 校验测试（82 条全过），`scripts/test-events.mjs` 扩充结构化与混合 ID 用例，`scripts/test-host.mjs` 补齐无 `Origin` / 空 `Host` / IPv6 / `?v=` 媒体断言。
- `.github/workflows/ci.yml` 新增 `test-plugin.mjs`、`cargo test`（`kfocr`）与 `cargo test -p tack-ocr`。
- `scripts/build-plugin.ps1` 改为直接从 `plugin/package.json` 读取版本号，消除硬编码漂移。

### 实测（`Valorant 2026.11.30 - 22.54.29.03.DVR.mp4`，RTX 4070）

- `--extract full`（默认，结构化 + crop + upscale=2）：抽帧 7.01–10.04s / OCR **2.3–2.5s** / 切片 9.2–9.3s / 合计 **19.2–22.2s**（5 杀 / 5 段 / 25.02s / 57.9 MB / `8DC3DE69EA41`）
- `--extract hybrid`：粗扫 CUDA 0.95s + 精扫 4.18s（50s/120s）/ 总 OCR 4.1s / 合计 **17.5–19.7s**（5 杀 / 5 段 / 25.02s / 57.9 MB / `8DC3DE69EA41`）
- `--no-crop`：抽帧 6.96s / OCR 2.6s / 切片 9.4s / 合计 **19.4s**（5 杀 / 5 段 / 25.02s / 57.9 MB / `8DC3DE69EA41`）

## 0.3.2 — 2026-12-01

修两条判定逻辑：auto 档推断本机 ID 时，若「我被杀」那行的敌方是拉丁 ID，会把本机 ID 截短一个字，
于是多算一次击杀、多剪一段自己阵亡（BUGS #4）；单行击杀在淡出时被读成带尾巴的变体，同一次击杀
算两次（BUGS #5）。引擎其余环节与成片口径不变；同一条素材（2026.11.30）从 7 杀 / 6 段 / 34.52s
收敛到 5 杀 / 5 段 / 25.02s。

### 修复

- **`bestPrefixFor` 的裸行规则改成按支持度加权**：`Ed1son 乐邦詹士` 剥掉敌方拉丁 ID 后正好等于本机 ID，
  旧的「前缀不能等于任何支持者」把正确候选 `乐邦詹士` 否掉、退化成 `乐邦詹`，
  9.5s 那次自己被击杀就成了本机击杀（7 杀 / 6 段 / 34.52s）。现在只有裸行占该前缀过半支持度才截断，
  实测复跑得到 6 杀 / 5 段 / 29.52s，与显式 `--local-id 乐邦詹士` 一致。
- **`mergeVariantEvents` 认「淡入淡出变体」**：`killEvents` 的事件多带 `endT` / `hits`，
  合并判据从「开始时间相差 ≤1.5s」补成「窗口不重叠 + 首尾相接 ≤1.0s + 其中一段只闪了 ≤1.0s」。
  实测 `乐邦詹士country`（69.5→73.5，9 帧）与淡出时被读成 `乐邦詹士countryA` 的那一帧
  （74.0，1 帧）不再算两次，最终 5 杀 / 5 段 / 25.02s。
- `scripts/test-events.mjs` 补四条回归：本机被杀行（裸 ID）不截短 ID、淡出变体、淡入变体、
  紧邻的两次真击杀不合并。

### 部署提醒

插件包自带一份引擎副本（`<profile>/node_modules/@local/auto-reel/engine/`），`resolveConfig` 优先用它；
只改仓库 `scripts/` 不会影响已安装的工具，要重新打包安装或同步该副本。

## 0.3.1 — 2026-11-30

修 0.3.0 包里的版本号，顺手把整个仓库的文档翻新一遍。引擎与判定逻辑一行没改，成片口径与 0.3.0 相同。

### 修复

- **`/autoreel/api/health` 报旧版本号**：`plugin/index.js` 顶部原来有一份写死的 `VERSION` 常量，0.3.0
  的包里还停在 `0.2.1`。现在改成运行时读 `plugin/package.json`，以后发版只改 package.json 一处。

### 文档整体翻新

- README、`plugin/docs/DETAIL.md`、`docs/BENCHMARKS.md`、`docs/ENGINE-NOTES.md` 按 0.3.0 的代码
  重写；`docs/PLUGIN-PLAN.md` 从 371 行的计划书压缩成 218 行的「当前实现说明」（文件名保留，
  代码注释仍在引用）；`BUGS.md` 与 `TODO.md` 移到 `docs/history/` 并加了归档说明与索引。
- `SECURITY.md`、`THIRD_PARTY.md`、`docs/PUBLISHING.md`、`third_party/README.md`、
  `presentation/README.md` 同步 0.3.0 事实：PS 引擎下线、`docs/parity-report.json` 删除、
  Tack 快照行数改为实测值（5 个 `.rs`，3533 行 / 130 KB）。
- 代码注释里残留的 PS 引擎说法（`highlight.mjs` / `events.mjs` / `replays.js` / `round.mjs` /
  `kfocr/src/main.rs`）一并清掉，只保留必要的「历史语义」说明。


## 0.3.0 — 2026-11-30

引擎收敛成单一 JS 实现（PowerShell 引擎下线），海报墙改成就地播放，媒体改直连本机 HTTP。
成片口径不变：同一条素材在新旧引擎下逐字节一致。

### 引擎：只剩 JS 实现

- **`scripts/highlight.ps1` 与 `scripts/lib/*.ps1` 整体下线**，`scripts/highlight.mjs` 是唯一引擎
  （`--machine` 事件流格式不变）。插件侧同步去掉 `engine` / `scriptPath` / `pwshPath` 三个配置项，
  `engine: auto|ps` 的回落路径不存在了；`plugin/lib/engine.js` 只剩一条 JS 命令行拼装。
- 删掉只为对拍保留的开关：`--legacy-extract`（逐槽各解一遍整片）、`--single-ocr`（每帧一个进程）。
  marker 行解析抽成一处，OCR 段与 `--marker` 兜底共用。
- `kfocr` 去掉 `--stats` 与只为统计保留的像素特征（`ink` / `dark` / `mean_luma`），只留判空与
  行首黄框采样。
- **一致性复核**：同一条素材（2025.09.14，454 MB，2560×1440@60）分别用改前的 PS 引擎、
  改前的 JS 引擎、当前 CLI、当前插件全链路各跑一遍 —— 四份成片 SHA-256 全是 `7EC27529…`，
  `kills.json` 除 `generatedAt` 外逐字节相同（5 杀 / 4 段 / 24.02s / 50.9 MB）。

### 海报墙（右栏）

- 播放器改成在网格里**原位展开**（`grid-column: 1/-1`）：点哪张卡片就在哪播放，选中后平滑滚入
  视野；卡片去掉 `data-active` 选中态，展开即选中。
- **击杀打点**在视频元数据未就绪时先等 `loadedmetadata` 再 seek，刚打开就点跳转不会失效。
- **修 `<video>` 拖不动进度**：`mediaUrl` 由 Host 侧补上本机 origin（优先声明的 origin，其次按
  loopback Host 回填），绕开 Electron 自定义协议（`dsh-app://`）不支持 Range seek 的问题；
  `serveFile` 同时补 `ETag` 与 `Cache-Control: no-cache`，读流随响应关闭销毁。
- 画廊改成 1 / 2 / 3 列响应式（440px / 860px 断点）；面板入口从纯图标按钮换成带文字的
  「海报墙 ›」胶囊。

### 仓库清理与文档

- 删 `prototype/` 静态原型、`scripts/build-wall-prototype.mjs`、`scripts/bench-kfocr-filter.mjs`、
  `scripts/test-parity.mjs`、`scripts/test-events.ps1`、`scripts/test-marker.mjs` 与
  `docs/parity-report.json`（金样改由上面的逐字节复核承担）。
- 新增 `presentation/`：9 页 AutoReel 介绍稿（`index.html` + 素材 + 导出说明），
  导出产物 `presentation/out/` 不入库。
- README / THIRD_PARTY 里「PowerShell 引擎 / `engine: ps` 回落」等已失效的说法同步清掉。

### 代码审查修复（2026-11-25）

来自 `CODE-REVIEW-20261125-fixed.md` 的 P1/P2 修复。

### 安全

- `/autoreel/*` 路由现在校验 Origin/Host（同源 + 回环），并去掉 `Access-Control-Allow-Origin: *`；
  会改状态的方法要求 `application/json`，跨站的 `text/plain` 简单请求直接 415。与
  `docs/PLUGIN-PLAN.md` 的「路由只服务本机」一致。
- `/autoreel/api/health` 改成异步探测 + 30s 缓存，不再用 `execFileSync` 钉住宿主事件循环。

### 判定与引擎一致性

- **本机 ID 推断**：raw/CJK 两条候选打平时，若 raw 前缀只是「行首图标噪声 + 干净 ID」，
  取干净的那一支（`IV 比奇堡恶霸鱼 …` 不再变成 `IV比奇堡恶霸鱼` 而漏杀）。JS/PS 同步 + 用例。
- **本机 ID 不再被 OCR 变体截短**（BUGS #2）：同一行被读成多个变体时，截断前缀的支持度反而最高，
  会把 ID 少认一个字、把受害者当成本机击杀。现在按「同一文本权重封顶 2」计票，并在
  「支持度 ≥ 最高 × 0.75」的候选里取最长前缀。实测 10.13 素材 7 杀 → 5 杀（真值）。
- **ID 推断补上余串护栏**（BUGS #3）：英文 ID + 同一个中文受害者会推出受害者名（整条 0 杀）、
  3/4 同一受害者会把受害者并进 ID（静默少杀）。现在候选前缀的支持者里必须有 ≥2 条像受害者
  的余串才允许当选；同时撤掉会吞掉连续多杀的时间窗聚合。JS/PS 各补 4 条用例。
- **默认不再整片硬解**：`--hwaccel` 默认 `auto`，但只在 `--extract keyframe`（快档）里真的探测；
  full 模式一律软解。整片硬解的像素与软解不一致，会让 JS 与 PS 抽出不同的帧，而且实测更慢。
- **`+faststart` 统一到拼接那一步**（两个引擎都只在成片上加），成片容器与 SHA 才可比；
  `test-parity` 的逐字节断言恢复意义。
- **PS 引擎也写 `out/<素材>/kills.json`**（victim / timeInReel / segment / tier / reel），
  回落时作品库不再「待分析」；成片改成先写 `.tmp` 再 rename，取消不会留半截覆盖旧片。
- **单帧分块不再整块丢行**：kfocr 只在 >1 张时输出 `F` 分组行，两个引擎都对「分块只剩 1 张」兜底。

### 作品库

- 侧车的 `reel.sizeMb` 与文件实际大小对不上时回落 `ffprobe`——取消/崩溃留下的
  「截断成片 + 旧侧车」不再被当成正常成片报旧时长/杀数。
- 侧车缺 `fps` 时不再显示 `0fps`；手工变体不再触发整墙的「待分析」提示。

### kfocr

- 模型目录缺 `det.rten` / `rec.rten` / `ppocrv6_dict.txt` 时启动即报错（懒加载下整块空槽会
  静默 exit 0，把真因盖住）；加载失败走 `eprintln!` + exit(2)，不再 panic 只打印枚举名。
- `M` 行改成「分值在前、路径在最后」，路径含 TAB 也不会丢 marker。
- `--marker` 与 `--with-marker`、`--stats` 与 `--with-marker` 互斥，不再静默只执行一个。
- `--list` 认 UTF-16 BOM 并明确报错（PowerShell 5.1 默认编码），路径尾随空格不再被 `trim()` 改坏，
  重复路径保序去重；`--dedup-max` 不再接受 1.0（那等于「只推理一帧」）。

### 面板

- 插件重启后工具卡片不再永久停在「正在剪辑…」，改为按工具结果收尾并显示成片。
- 面板选「标准（逐帧精确）」时不再继承配置里的 `fastCopy`/`extract: keyframe`。
- `pre`/`post` 区间统一为 0–10（与服务端校验一致）。
- **以「源码目录（link）」安装时按 realpath 还原包目录**：以前 HERE 落在 profile 的
  junction 上，`scripts/`、`kfocr/`、`out/` 全找不到，插件会静默退化成 pwsh 引擎。

### 刻意不做

- **不引入自动超时 / 看门狗去 `taskkill` 引擎进程树**：AutoReel 通常在 Valorant 运行时使用，
  自动强杀进程与腾讯 ACE 反作弊存在冲突风险。卡死仍由用户显式取消（`job_kill` / 面板「取消」）处理。

## 0.2.1 — 2026-11-25

### 新增：海报墙（作品库）

- 右栏第二个页签：把 `out/` 里的成片列成海报墙——真帧封面、时长/体积/分辨率、杀数与连杀等级
  （ACE / 4K / 3K）、收藏筛选、搜索、排序，点开就地播放。窄栏是收起形态，右栏展开即宽屏形态。
- 引擎现在会给每个成片留**侧车**：`out/<素材>/kills.json`（每杀的时间/受害者/段号、`tier`、本机 ID）
  与 `poster.jpg`（封面，取自成片里场景切换最剧烈的一帧）。这两份只给作品库用，删了不影响成片。
- `GET /autoreel/api/library` 重做：按目录列出所有 `.mp4`（含 `highlight_reel_ACE.mp4` 这类变体），
  带 `mediaUrl` / `posterUrl` / 杀数 / tier / 汇总；`/autoreel/media` 放行封面图（仍只读、仅输出目录）。
- 这一版之前剪的成片没有侧车，界面标「待分析」——重剪一次即可补上。

### 附：设计原型

- `prototype/` 与 `scripts/build-wall-prototype.mjs`：零依赖静态原型，用本机真实成片驱动
  （ffprobe 探测 + 真帧封面 + 真播放），是这个页签的设计基准。

## 0.2.0 — 2026-11-24

### 性能：端到端 51.2s → 18.9s（2.7×），成片逐字节不变

优化全部落在「不做无用的活」上，判定逻辑一行没改，所以同一条素材的成片 SHA256 与 0.1.0 完全一致。

- **OCR 前置过滤 + 帧间去重**（`kfocr`，默认开）：推理前先扫像素，击杀条底色（青绿 + 红）占比低于 6%
  且行首金框低于 1% 就判空槽，直接跳过；降采样成 32×8 灰度块算 MAD，够像就复用上一帧结果。
  720 帧里只有 159 帧真需要推理，OCR 阶段 32.3s → **2.9s**。
  阈值不是拍脑袋定的：拿 `rows.json` 当标注标定，真击杀帧底色最低 0.1191、空槽 p95 只有 0.0511，
  取 0.06 两边都有 2× 余量；换地图/改 HUD 缩放后用 `scripts/bench-kfocr-filter.mjs` 复核（0 丢帧才通过）。
- **OCR 分块并发**（`--ocr-jobs`，默认按核数 auto）：13.2s → 3.8s（4 路），四种并发的成片全部一致。
- 新增 `--no-prefilter` / `--no-dedup` 两个 A/B 开关，可退回旧行为逐字节对拍。

### 新增速度开关（默认档不变）

| 开关 | 效果 | 代价 |
|---|---|---|
| `--fast-copy` | 切片 `-c copy` 无损直剪，9.0s → 0.6s | 段落对齐关键帧（成片 26.04s vs 25.52s）、体积约 2× |
| `--extract keyframe` | GOP ≤ 0.5s 时只解关键帧，抽帧 9.45s → 1.21s | 取样帧差 ±1 帧，个别 OCR 噪声判定会变 |
| `--encoder nvenc` / `auto` | 硬编，约快 10% | 同画质体积约 1.7× |
| `--cut-jobs <n>` | 切片并发 | 实测几乎无收益（x264 已吃满核心） |

全开（`--fast-copy --extract keyframe`）一条 120s 素材 **5.9s** 出片。
插件侧对应配置项：`encoder` / `fastCopy` / `extract` / `ocrJobs` / `cutJobs`（只在配置文件里生效，面板不暴露）。

### 修复

- **敌方击杀被误判成本机击杀**：本机 ID 是别人名字的前缀、或敌方拉丁 ID 被当成图标噪声剥掉时，
  「敌人杀我」会被剪成本机击杀。现在用「行首淡黄头像框」逐行否决，金框通道不可用时自动退回纯文本判定并告警。

### 其他

- 侧栏面板重做，默认浅色主题。
- `kfocr` 新增 `--stats`（只算像素特征，校准阈值用）与 `--prefilter-min` / `--prefilter-yellow` / `--dedup-max`。
- 新增 `scripts/bench-kfocr-filter.mjs`：给定一份中间产物，输出三分位分布与阈值扫描，默认阈值会丢真击杀帧时退出码 1。
- 文档：`docs/BENCHMARKS.md` 新增本轮实测章节，含三条负结果（整片硬解比软解慢、nvenc 只快 10%、
  关键帧抽帧会改变判定）；README / `plugin/docs/DETAIL.md` 同步耗时与新配置。

## 0.1.0 — 2026-11-18

首个公开版本。

- DSH 插件（对话工具 `auto_reel` + 工具卡片 + 右侧栏面板）与命令行两种形态；
- 抽帧 → 击杀信息栏 OCR → 按屏幕占位重建击杀事件 → 切片 → 拼接；
- 本机玩家按「行首淡黄头像框」自动识别，分辨率自适应（1080p / 2K / 4K / 21:9 / 16:10）；
- JS 引擎默认，PowerShell 引擎作为回落；自包含 tgz 内含引擎、`kfocr.exe` 与 OCR 模型。
