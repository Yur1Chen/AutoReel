# AutoReel 介绍演示稿

9 页，16:9（1920×1080 逻辑画布），面向玩家 / 普通用户的 AutoReel 介绍稿。

## 看它

直接双击 `index.html`，方向键翻页；`F11` 全屏后是 16:9。底部有上一页 / 下一页和页码。

先看 `out/overview.png` 判断整套节奏，再打开单页或 PDF。`out/pdf-pages/` 是 PDF 逐页栅格化的复核图，不是交付页；交付以 `out/pages/` 和 `out/deck.pdf` 为准。`out/` 是导出产物，不入库（见仓库 `.gitignore`）。

## 导出

在 `D:\AIworks\skills\yu-apple` 下执行：

```powershell
node scripts\deck.mjs check  --input "D:\AIworks\AutoReel\presentation\index.html" --out "D:\AIworks\AutoReel\presentation\out"
node scripts\deck.mjs render --input "D:\AIworks\AutoReel\presentation\index.html" --out "D:\AIworks\AutoReel\presentation\out" --scale 2 --tile-width 960 --columns 3
node scripts\deck.mjs pdf    --input "D:\AIworks\AutoReel\presentation\index.html" --out "D:\AIworks\AutoReel\presentation\out"
```

产出：

- `out/pages/P01.png` … `P09.png`：单页 3840×2160；
- `out/overview.png`：全页总览；
- `out/deck.pdf`：16:9 PDF，保留原生文字与矢量图形。

## 页序

| 页 | 主张 | 素材 |
|---|---|---|
| 01 | 高光，不该埋在回放里 | 实测画面 |
| 02 | 录一场只要一个键，剪一条却要来回拖时间轴 | 120s 时间轴 |
| 03 | 一句话，换一条成片 | 对话气泡 + 结果卡 |
| 04 | 它不猜你在打谁，它读右上角的击杀信息栏 | 全 HUD + 击杀条放大 |
| 05 | 换账号、换分辨率，都不用重新设置 | 画幅示意 |
| 06 | 120 秒进，25 秒出 | 实测数据表 |
| 07 | 剪完的片子，自己排成一面墙 | 作品库截图 |
| 08 | 它只做一件事，也先把边界说清楚 | 能力 / 限制 |
| 09 | 回放留着，高光剪出来 | 收束 + 入口 |

## 素材来源

- `assets/cover.jpg`、`assets/hud.jpg`、`assets/killfeed.jpg`：从
  `out/2025.09.14 - 10.48.16.04/highlight_reel.mp4` 用 ffmpeg 抽帧（2560×1440）。
  `killfeed.jpg` 是右上角 800×200 的 1:1 裁切，用来放大展示三槽位识别。
- `assets/wall.jpg`：2026-11 用 Playwright 渲染当时的设计原型 `prototype/index.html`（1440 CSS 宽、
  DPR 2，2880×3742 全页截图），裁顶部使用。**那个原型目录已在 0.3.0 删除**，成图仍保留在本目录；
  作品库是设计原型，数据来自本机真实成片。
- `assets/theater.jpg`：原为原型目录里的 `prototype/shots/theater.jpg`（1440×900），原型目录已删除，
  成图保留在 `assets/`，用作播放器形态示意。
- `assets/icon.svg`：`plugin/icon.svg`。
- 数据：`README.md`、`docs/BENCHMARKS.md`、`CHANGELOG.md`。

## 验收

- `deck.mjs check`：9 页通过，0 缺图、0 浏览器错误。
- 单页 PNG：9 张，均为 3840×2160。
- PDF：9 页，2880×1620 pt（96 dpi 下 3840×2160），无空白页；已用 pdfjs 逐页栅格化复核。
- PDF 导出时为避免 Chromium 把 `box-shadow` 的透明层渲染成色块，打印样式移除了阴影，
  并给作品墙和画幅面板补了 1px 边框；HTML / PNG 仍保留阴影。内容与页序一致。

## 说明与限制

- 性能数字来自 2026-11-24 的实测（RTX 4070 / 16 线程，120s / 2560×1440 / 60fps 素材）；
  换机器会变，文档里也不把它写成普遍保证。
- 25.02s / 54.8 MB / 5 杀 / 4 段来自 `docs/BENCHMARKS.md` 的 2025.09.14 素材。
- 作品库截图是设计原型，不是插件最终 UI 的逐像素截图；页脚已标注。0.3.0 的海报墙已改成
  网格内就地展开，与本稿的截图版式不完全一致。
- 击杀条裁切只有 800×200 原始像素，4K 页面上会轻微放大；没有用它暗示更多细节。
- 字体在 Windows 上用微软雅黑渲染；换到 macOS（苹方）后需重新检查换行。
- 实测表里的玩家 ID 来自项目公开文档；对外分享若需匿名，可改成“对手 A / B”。
