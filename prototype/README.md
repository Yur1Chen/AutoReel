# 海报墙原型（v1 方向验证用）

用**本机真实的 13 个成片**驱动的静态页面：真帧封面、真时长/体积/分辨率、真播放。
用来定「海报墙长什么样、展开到多宽、哪些信息值得留」，不是最终实现。

效果图在 [`shots/`](shots)：`wall-wide.jpg`（宽屏）、`wall-compact.jpg`（收起）、
`wall-thumb.jpg`（横版）、`theater.jpg`（播放器）。

## 看它

直接双击 `index.html`（Chrome / Edge 都行），或在仓库根目录跑：

```
start prototype\index.html
```

地址栏还能带形态参数：

| 地址 | 形态 |
|---|---|
| `index.html` | 宽屏（1360px，默认） |
| `index.html#compact` | 收起（780px，侧栏宽度） |
| `index.html#thumb` | 横版缩略图墙（16:9） |
| `index.html#open=r11` | 直接打开某部的播放器 |

页面里「展开 / 收起」按钮（或按 `E`）在 780 ↔ 1360px 之间切换，就是设计稿里
Studio(720px) / Gallery(1440px) 那个宽度变化的验证。

## 重新生成

```
node scripts\build-wall-prototype.mjs
```

它只读 `out/`，不重新剪辑、不改任何成片：

1. `ffprobe` 每部成片 → 时长 / 分辨率 / 帧率 / 体积；
2. 取「场景切换最剧烈的那一帧」当封面（`ffmpeg select='gt(scene,0.28)'`，没有明显切换就退到片长 45%），
   存成 `posters/rNN.jpg`（1280 宽，~90 KB）；
3. 杀数/段数/本机 ID 依次取 `out/<素材>/kills.json` → `docs/parity-report.json` → `out/_parity/report.json`，
   都没有就留空，UI 显示「待分析」；
4. 产出 `data.js`（`window.__WALL_DATA__`）+ `data.json`。

## 和设计稿的差距（都是**数据**缺，不是 UI 缺）

| 设计稿有 | 原型现状 | 补齐需要什么 |
|---|---|---|
| 地图名 / 特工名 | 无，标题只显示「11月21日 23:24」 | 认地图 HUD / 结算界面，或读游戏日志 |
| 武器 / 爆头标记 | 无 | 击杀条里的武器图标要分类模型 |
| ACE / 4K 徽章（按单场交战） | 只有「N 杀」，段数为 1 且 ≥5 杀才敢标 ACE | 引擎把每段击杀数写进 `kills.json` |
| 2:3 竖版官方立绘 | 用真实画面裁 | 拿不到官方美术，也不该随包分发 |
| 击杀打点 / 火花线 | 无 | `kills.json` 补 `timeInReel`（引擎侧一行的事） |
| 自定义播放器（速度、上/下一个打点） | 原生 `<video>` 控件 | 有打点数据后值得做 |

## 落地到插件时还要做的

- Host：`/autoreel/api/library` 带上上面这些字段；新增封面路由（现在 `media` 路由只放行 `.mp4`）；
  封面在首次访问时用 ffmpeg 生成并缓存到 `out/<素材>/poster.jpg`。
- Client：把 `app.css` 的 token 换成 DSH 主题变量（`--dsw-alias-*`），挂到 `shell.overlay`（宽屏弹层），
  保留「展开/收起」两档宽度。
- 本原型**零依赖**（不引 Tailwind / 字体 / 图标 CDN），移植时不会有离线问题。

`data.js` / `posters/` / `shots/` 都是生成物，改样式直接改 `app.css` / `app.js` 即可。
