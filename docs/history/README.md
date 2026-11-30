# docs/history

> 0.3.0（2026-11-30）之后归档的下线文档。这里的文字**只作历史记录**，不是当前手册：
> 判断工具现在的行为，请看代码与 [CHANGELOG.md](../../CHANGELOG.md)。

## 这里有什么

| 文档 | 讲什么 | 时间范围 |
|---|---|---|
| [BUGS.md](BUGS.md) | 剪片时踩到的 killfeed 判定 bug：现象、复现步骤、根因、修法与验收清单（5 条，均已修）。截图在 [bug-assets/](../bug-assets/) | 2026-11-21 — 2026-11-30 |
| [TODO.md](TODO.md) | 还没动手的改进：撞名判定、按回合切分、槽位扩展、金框判据，含实测数据与代价估算。截图在 [todo-assets/](../todo-assets/) | 2026-11-23 — 2026-11-30 |

## 怎么读

- 两篇都是过程记录（回答「当初为什么这么改」），条目、复现步骤、截图保留原样，只把相对链接改到从本目录出发的路径。
- 文中「JS 引擎与 PS 引擎都中 / 两边同步改」是 0.3.0 之前的**历史事实**：PS 引擎（`scripts/highlight.ps1`、
  `scripts/lib/events.ps1`、`scripts/test-events.ps1`）与对拍脚本（`scripts/test-parity.mjs`、
  `scripts/bench-kfocr-filter.mjs`、`prototype/`、`docs/parity-report.json`）已在 0.3.0 删除，
  现在只剩 JS 引擎（`scripts/highlight.mjs`）。
- 条目里的命令、行号、性能数字都停在当时的版本，照抄会失效；下面这些替代物才是现在还成立的。

## 当前有效的替代物

- [CHANGELOG.md](../../CHANGELOG.md) —— 版本变化与每次发版的成片口径（0.3.0 起单引擎、逐字节复核）。
- [docs/BENCHMARKS.md](../BENCHMARKS.md) —— 端到端耗时、抽帧 / OCR 的实测与取舍，换机器需重测。
- [docs/ENGINE-NOTES.md](../ENGINE-NOTES.md) —— 实现笔记：本机 ID 怎么推断、killfeed 事件怎么重建。
- `scripts/test-*.mjs` —— 现在的测试：`test-events.mjs`（归一化、ID 推断、逐行金框、分段），
  外加 `test-client.mjs`、`test-host.mjs`、`test-plugin.mjs`。
