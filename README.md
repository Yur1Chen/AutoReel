# AutoReel

从 NVIDIA 即时回放里按「击杀信息栏 OCR」自动剪出 Valorant 击杀集锦：抽帧 → OCR → 重建击杀事件 → 切片 → 拼接，产出一份 `highlight_reel.mp4`。

120s / 2560×1440 / 60fps 的素材，端到端 18.9s（优化前 51.2s），测量条件见 [docs/BENCHMARKS.md](docs/BENCHMARKS.md)。0.3.0 的四路复核：同一条 `2025.09.14`（454 MB）分别用改前的 PS 引擎、改前的 JS 引擎、当前 CLI、当前插件跑完，四份成片 SHA-256 完全一致（5 杀 / 4 段 / 24.02s / 50.9 MB），见 [CHANGELOG.md](CHANGELOG.md)。

## 功能

- **自动认本机玩家**：0.4.0 起采用「先切后识」+ 结构化 `S\t` 通道（`team` / `yellow_border` / `killer` / `victim`）与严格双边金框判定，免疫敌方金发头像与暖色背景噪点；raw/clean 双轨计票既合并随机杂字，也保全 `S1小王` / `DJ阿强` 等真实混合 ID。
- **分辨率自适应**：1080p / 2K / 4K / 21:9 / 16:10 共用一套 ROI 规则（高度相对 1440p 等比缩放、贴右边缘），不用配参数。
- **按屏幕占位重建 killfeed**：复活后再杀、跨回合重名、同屏多条都不会漏剪或重复剪；连杀并成一段，段与段不重叠。
- **单一 JS 引擎**：Node 编排，OCR 走自带的 `kfocr.exe`（Rust + rten），不需要 PowerShell。
- **不跑无用的 OCR**：空槽帧在推理前就被像素判据跳过，连续同帧复用上一次结果；先切后识默认 `--upscale 2`，120s 素材实测 OCR 仅 **2.3–2.5s**（总耗时 **19.2–22.2s**），可选 `--extract hybrid`（粗扫 CUDA + 精扫活跃窗口，实测 **17.5–19.7s** 且成片逐字节一致）。
- **三种用法**：对话工具 `auto_reel`、右栏面板、命令行；成片另外汇成海报墙。

## 安装

**Release tgz（推荐）**：包内自带引擎、`kfocr.exe` 与 OCR 模型，装完即可用。

```
https://github.com/Yur1Chen/AutoReel/releases/latest/download/auto-reel.tgz
```

在 DSH 的**插件**页 →「添加插件」填这个地址，或让 agent 用 `plugin_manager` 的 `install_bundle` 指向它；装完刷新页面。

**源码目录（仅开发）**：把 [`plugin/`](plugin) 作为本地路径装进去，改代码不用打包；先 `remove_bundle` 再 `install_bundle <仓库路径>\plugin`（不接受同名覆盖）。这条路没有包内的 `bin/` 与 `models/`：引擎直接跑仓库的 `scripts/highlight.mjs`，但要先 `cargo build --release --offline` 生成 `kfocr\target\release\kfocr.exe`，并在插件配置里用 `modelsDir` 指向模型目录。

从源码 link 换成 tgz 前先提交：pnpm 会顺着 junction 清空仓库里的 `plugin/`，见 [docs/PUBLISHING.md](docs/PUBLISHING.md) 的「已知坑」。

## 运行前需要

| 依赖 | 说明 |
|---|---|
| Windows | 只在 Windows 上验证过（依赖 `explorer`、`%LOCALAPPDATA%`、`.exe`） |
| DeepSeek Harness | 插件宿主，安装时校验 `engines.dsh: ^0.2.2-rc.3` |
| **ffmpeg 9** | `ffmpeg` / `ffprobe` 在 PATH 里；不随包分发，`winget install Gyan.FFmpeg` |
| Node | 由 DSH 自带，不用另装 |
| OCR 模型 | `det.rten` / `rec.rten` / `ppocrv6_dict.txt`；tgz 自带 `models/`，源码安装用 `modelsDir` 或 `TACK_OCR_MODELS` |

0.3.0 起不再需要 PowerShell 7，插件配置里也没有 `engine` / `scriptPath` / `pwshPath` 了（从 0.2.x 升级时删掉即可）。装好后访问 `/autoreel/api/health`，会逐项自检并点名缺哪一项。

## 用法

**对话**：说「把最近一条回放剪一下」。工具 `auto_reel` 的参数：`source`（省略或 `latest` = 回放目录里最新的 `.DVR.mp4`）、`localId`（默认 `auto`）、`roi`（默认 `auto`）、`waitSeconds`（默认 45；超时返回作业 id，用 `job_output` 继续收）。结果卡片里有进度、逐条击杀、可拖动的播放器与「打开目录」。

**右栏面板**：右栏 → AutoReel 卡片。回放目录、回放文件（可选「最新一条（自动）」）、输出目录、击杀前/后秒数（0–10，预设 2+1、3.5+1.5、5+2）、剪辑速度（标准逐帧精确 / 极速直剪）都在这里；保存后即时生效，设置写 `%LOCALAPPDATA%\AutoReel\settings.json`。「剪这条回放」和工具共用同一条执行路径。

**命令行**（不经插件，需要自己给模型目录）：

```powershell
node scripts\highlight.mjs --source "<...>.DVR.mp4" --models "D:\path\to\models" --release
# 常用：--pre 3.5 --post 1.5 --out <目录> --roi "x,w,h,y1,y2,y3" --scan-fps 2
# 提速：--extract hybrid（关键帧粗扫 + 活跃窗口软解精扫，兼得速度与帧级精度）
#       --fast-copy（切片 9.0s→0.6s，段首尾对齐关键帧，体积约 2×）
#       --extract keyframe（抽帧 9.45s→1.21s，取样帧差 ±1 帧，个别判定会变）
# 调试/A/B：--upscale <0|2|3|4>（先切后识默认 2）  --no-crop（关掉先切后识）
```

完整参数见 [scripts/highlight.mjs](scripts/highlight.mjs) 的文件头注释。

## 它是怎么工作的

1. **抽帧**：ffmpeg 一次解码 + `split=3`，按 2fps 裁出击杀条 3 个槽位（120s 素材 720 张 PNG）。
2. **OCR**：`kfocr --list` 分批识别（批长 60，默认开启先切后识、`--structured` 与 `--upscale 2`）；拆出 `killer` / `victim` 分别识别，空槽与连续同帧在推理前挡掉，同时采样严格双边黄框判断本机玩家。
3. **重建**：优先走结构化 `team` / `yellowBar` / `killer` / `victim` 通道（非结构化行自动回退前缀匹配），按屏幕占位还原击杀事件、合并 OCR 抖动变体，按单场击杀数定 `tier`。
4. **切片 + 拼接**：每段取击杀前 3.5s 到后 1.5s，段间钳制不重叠；每段默认用 x264 重编码，再无损 concat 并加 `+faststart`；成片、`kills.json` 与封面全部先写 `.tmp` 再集中原子 `rename` 提交。

## 产出物

`out/<素材名>/`（源码安装默认写仓库 `out/`，tgz 安装默认写 `%LOCALAPPDATA%\AutoReel\out`；素材名 = 文件名去掉 `Valorant ` 前缀和 `.DVR` 后缀）：

- `highlight_reel.mp4`：成片；
- `kills.json`：侧车，记录每杀的时间、`killer` / `victim` / `team`、段号、`tier` 与本机 ID；
- `poster.jpg`：封面，960 宽，从成片里取的一帧（优先最高连杀段）；海报墙 `posterUrl` 带 `?v=<posterMtime>` 防缓存。

后两份只给作品库/海报墙读，删了不影响成片：缺 `kills.json` 时那一部显示「待分析」，缺 `poster.jpg` 会按需补一张；作品库支持 4 并发扫描与 LRU 探测缓存。中间产物（抽帧、OCR 结果、切片）默认放系统临时目录（每次运行独立隔离目录），跑完删除；要排查或复用加 `--keep-work`，配合 `--reuse`。

## 作品库（海报墙）

右栏第二个页签：把输出目录里的成片列成一面墙——真帧封面、时长/体积/分辨率、杀数与连杀等级、收藏、搜索、排序、杀数筛选。点卡片就在网格里原位展开播放器（不离开网格，选中后滚入视野），下面的击杀打点可以直接跳到那一条；网格按宽度 1 / 2 / 3 列响应式，用右栏的展开按钮切宽屏。

媒体 URL 走本机 HTTP origin（`/autoreel/media/...`，带 Range），避开 Electron 自定义协议下 `<video>` 拖不动进度的问题。

`presentation/` 里有一份 9 页介绍稿（`index.html`，方向键翻页），导出产物 `presentation/out/` 不入库。

## 仓库结构

```
kfocr/          OCR CLI（Rust + rten；依赖 third_party/ 里的 Tack 快照）
third_party/    Tack 源码最小快照（tack-ocr + tack-core::punct），双许可全文随目录
scripts/        引擎 highlight.mjs、lib/（事件重建 / ROI / 进程）、用例与打包脚本
plugin/         DSH 插件：Host 工具与后台作业、HTTP 路由，Client 卡片 / 面板 / 海报墙
presentation/   9 页介绍稿（index.html + 素材；out/ 是导出产物，不入库）
docs/           实测数据、引擎笔记、插件方案、分发待办、历史 BUGS/TODO
out/            成片（不入库）
```

## 文档

| 文档 | 内容 |
|---|---|
| [CHANGELOG.md](CHANGELOG.md) | 版本日志；0.4.0 的结构化 OCR 通道 / hybrid 抽帧 / 安全修复，0.3.2 的判定修复，0.3.0 的引擎收敛 |
| [docs/BENCHMARKS.md](docs/BENCHMARKS.md) | 实测：端到端与分阶段耗时、0.4.0 先切后识 / `upscale` / `hybrid` A/B、编码与批处理拐点 |
| [docs/KFOCR-CROP.md](docs/KFOCR-CROP.md) | `kfocr` 击杀条先切后识的判据、参数、边界与验证方法 |
| [docs/ENGINE-NOTES.md](docs/ENGINE-NOTES.md) | 本机 ID 推断、事件重建模型、修过的 bug、JS 移植的语义坑 |
| [docs/PLUGIN-PLAN.md](docs/PLUGIN-PLAN.md) | 实现设计与契约：双半结构、路由、作业、0.3.0 的沿革 |
| [docs/PUBLISHING.md](docs/PUBLISHING.md) | 分发待办、安装三条路的取舍、已知坑 |
| [docs/history/](docs/history) | 历史 BUGS.md 与 TODO.md（已从仓库根移入） |
| [plugin/docs/DETAIL.md](plugin/docs/DETAIL.md) | 插件实现细节：Host/Client 组成、路由、事件、配置与输出契约 |
| [THIRD_PARTY.md](THIRD_PARTY.md) / [SECURITY.md](SECURITY.md) | 第三方组件与许可；本机 HTTP 路由的边界与数据流向 |

## 已知限制

- **Windows only**：依赖 `explorer /select`、`%LOCALAPPDATA%` 与 `.exe`。
- **OCR 依赖 Tack**：Tack 仍未完成、未公开；仓库用 `third_party/` 里的快照，不会自动跟进上游。
- **槽位固定 3 个**：同屏同时出现 4 条及以上击杀时装不下，会漏掉其中一条（扩到 5 格 OCR 次数 +67%）。
- **串行剪辑**：一次只跑一个任务，重复请求会被拒绝并提示当前任务 id。
- **卡住要手动取消**：为避免与 ACE 反作弊冲突，不自动强杀引擎进程树；用 `job_kill` 或面板「取消」。

## 许可

本仓库代码为 MIT（见 [LICENSE](LICENSE)）。tgz 里的 `kfocr.exe` 由 `third_party/` 的 Tack 源码快照编译而来（MIT OR Apache-2.0）；OCR 权重是 PP-OCRv6 Small（Apache-2.0），详见 [THIRD_PARTY.md](THIRD_PARTY.md)。
