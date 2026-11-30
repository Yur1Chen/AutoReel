# third_party：从 Tack 拿过来的最小快照

`kfocr` 的 OCR 依赖 Tack（作者的另一个项目）。Tack 目前**未完成、未公开**，所以这里放一份
最小快照，让本仓库 clone 下来就能 `cargo build`；Tack 完成并公开后应当删掉本目录、改回
git/crates.io 依赖（见 [`docs/PUBLISHING.md`](../docs/PUBLISHING.md) §2）。

## 快照信息

| 项 | 值 |
|---|---|
| 上游仓库 | `D:\AIworks\Tack`（私有，2026-11-18 快照） |
| 上游提交 | `9401a231f8a928e6f79a8ff7d7069abe85a6cf24`（私有仓库的本地提交，外部无法解析，仅作快照标识） |
| 许可证 | MIT OR Apache-2.0（见本目录 `LICENSE-MIT` / `LICENSE-APACHE`） |

## 有什么、没什么

| 目录 | 内容 | 说明 |
|---|---|---|
| `tack-ocr/` | `src/{lib,det,rec,order,preprocess}.rs`，5 个文件共约 3.5k 行 / 130 KB | 原样拷贝，未改一行代码；`Cargo.toml` 是重写的（上游用 workspace 继承，这里内联版本号），只保留 `rten` / `rten-tensor` / `tack-core` 三个依赖 |
| `tack-core/` | 只有 `src/punct.rs`（491 行 / 18 KB）+ 8 行 `lib.rs` | `tack-ocr` 只用到 `tack_core::punct` 的 6 个函数，整包两万多行里的其余模块（markdown、选句、翻译）与 OCR 无关，没有搬。crate 名字仍叫 `tack-core`，所以 `tack-ocr` 里的 `tack_core::punct::…` 调用不用改 |

**没有搬**：`tack`（GUI 主程序）、`tack-e2e`、`examples/`、`models/`（权重不入库，见仓库根
[THIRD_PARTY.md](../THIRD_PARTY.md)）。

## 同步方式

上游改动后，按下面几步更新（改动只可能落在 `tack-ocr/src` 与 `tack-core/src/punct.rs`）：

```powershell
# 1. 覆盖源码（在仓库根执行）
Copy-Item D:\AIworks\Tack\tack-ocr\src\*.rs third_party\tack-ocr\src\ -Force
Copy-Item D:\AIworks\Tack\tack-core\src\punct.rs third_party\tack-core\src\punct.rs -Force

# 2. 更新上面的"上游提交"
git -C D:\AIworks\Tack rev-parse HEAD

# 3. 重建 + 合成用例（不依赖录像与 OCR）
cd kfocr; cargo build --release; cd ..
node scripts\test-events.mjs

# 4. 可选：真素材复核。成片 SHA-256 应与 CHANGELOG.md 0.3.0「一致性复核」记录的
#    7EC27529… 一致，kills.json 除 generatedAt 外逐字节相同（5 杀 / 4 段 / 24.02s / 50.9 MB）
node scripts\highlight.mjs --source '<素材>.DVR.mp4' --release --out out\_sync_check
```

真素材那一步要显式给模型目录（`--models` 或 `TACK_OCR_MODELS`），并且素材是 2025.09.14 那条
（454 MB，2560×1440@60）；换别的素材就没有可比的哈希，只能看判定是否合理。

如果上游动的是判定逻辑，第 4 步的哈希本来就会变 —— 那是信号：确认新行为可接受，就把 CHANGELOG 里
记录的哈希/杀数更新成新的；不接受就整目录回退。只改注释、重命名这类无害改动不该让哈希变化。

如果上游给 `tack-ocr` 加了新依赖，记得同步 `third_party/tack-ocr/Cargo.toml` 的 `[dependencies]`。

## 切回上游依赖

Tack 公开后，删掉本目录，把 `kfocr/Cargo.toml` 改成：

```toml
tack-ocr  = { git = "https://github.com/Yur1Chen/Tack", rev = "<远端已推送的 40 位提交>" }
tack-core = { git = "https://github.com/Yur1Chen/Tack", rev = "<同一个提交>" }
```

`kfocr/src/main.rs` 不用动（只依赖 `tack_ocr::Engine::load` 与 `recognize_bgra`）。
