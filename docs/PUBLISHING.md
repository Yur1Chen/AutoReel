# 公开仓库与插件分发：操作手册

> 盘点时间 2026-12-29（v0.4.0 已发布）。前提：**Tack 是作者自研、尚未完成、也未公开的项目**。
> 本文记录"现状、还差什么、怎么做"，不重复 README 里的使用说明。

## 0. 现状

- 仓库已公开、源码可构建：`kfocr` 不依赖外部 Tack，`cargo test`（`kfocr` + `tack-ocr`）与 `cargo build --release --manifest-path kfocr/Cargo.toml` 在 CI 上每次都过。
- 0.4.0（2026-12-29）已发：tag `v0.4.0`，Release 两个附件 `auto-reel-0.4.0.tgz` 与稳定名
  `auto-reel.tgz`（同一份，36,127,931 字节，`sha256:6dbbd0437acd60d135368dc680135be0b7c13fed403faaa6fb91698d0cefd15f`）。
  主要包含：击杀条先切后识与结构化 `S\t` 通道、严格双边黄框、raw/clean 双轨混合 ID 保护、默认 `upscale=2`、
  `--extract hybrid` 粗精两阶段抽帧、跨文件原子提交、并发作品库 + LRU、安全与前端交互修复，以及 Rust/JS 单测与 CI 补齐。
  同一条金样（2026.11.30）在 `full`、`hybrid`、`--no-crop` 下 SHA-256 均为 `8DC3DE69EA41`。
- 0.3.2（2026-12-01）已发：tag `v0.3.2`，Release 两个附件 `auto-reel-0.3.2.tgz` 与稳定名
  `auto-reel.tgz`（同一份，28,416,891 字节）。它是判定逻辑的补丁版：修「本机被杀那行把 ID 截短」
  与「淡出变体把同一击杀算两次」（BUGS #4 / #5），同一条素材从 7 杀 / 6 段 / 34.52s 收敛到
  5 杀 / 5 段 / 25.02s。
- 0.3.1（2026-11-30）已发：tag `v0.3.1`，Release 两个附件 `auto-reel-0.3.1.tgz` 与稳定名
  `auto-reel.tgz`（同一份）。它是 0.3.0 的补丁版：修 `/autoreel/api/health` 报旧版本号，顺带整体翻新文档。
- 0.3.0（2026-11-30）的资产仍在：`auto-reel-0.3.0.tgz`（28,412,677 字节）。
- 包自包含：`engine/`（唯一的 JS 引擎）、`bin/kfocr.exe`、`models/`，外加 `LICENSE-APACHE`、`NOTICE`、
  `THIRD_PARTY.md`。外部唯一硬依赖是 **ffmpeg 9**（PATH 自备，不随包分发）。
- PowerShell 引擎已在 0.3.0 整体删除，插件不再有 `engine` / `scriptPath` / `pwshPath` 配置项，也不再需要 PowerShell 7。
- **没有阻塞项**。剩下的全是可选项：发不发 npm（§5）、要不要补一张首图。

## 1. 已经就绪

| 项 | 状态 |
|---|---|
| [LICENSE](../LICENSE) | MIT，与 `build-plugin.ps1` 写进包里的那份一致 |
| [.gitignore](../.gitignore) / [.gitattributes](../.gitattributes) | 排除 `out/`、`dist/`、`kfocr/target/`、`node_modules`、`presentation/out/`；文本统一 LF，`mp4 / DVR / tgz / exe / rten / png / jpg` 标二进制 |
| [plugin/package.json](../plugin/package.json) | `version: 0.4.0`、`license: MIT`、`engines.dsh: ^0.2.2-rc.3`，`repository` / `homepage` / `bugs` 已填 |
| `docs/parity-report.json` | **0.3.0 已删除**：PS 引擎下线后不再有双引擎对拍报告；逐字节复核改由 [CHANGELOG.md](../CHANGELOG.md) 0.3.0「一致性复核」记录的四路 A/B 承担（§2.1） |
| [README](../README.md) | 功能、安装、运行前提、用法、原理概览、文档索引、已知限制 |
| [scripts/build-plugin.ps1](../scripts/build-plugin.ps1) | 从 `plugin/package.json` 自动读取版本号，产出自包含 tgz：`engine/` + `bin/kfocr.exe` + `models/` + 许可，约 34.5 MB |
| [third_party/](../third_party/README.md) / [THIRD_PARTY.md](../THIRD_PARTY.md) | Tack 源码最小快照（`tack-ocr` + `punct`，双许可全文随目录）与第三方登记（模型 SHA256、Cargo 依赖、打包与不分发项） |
| 本地 git | `main` 已有提交与标签 `v0.1.0` / `v0.2.0` / `v0.3.0` / `v0.3.1` / `v0.3.2` / `v0.4.0`；远端 `Yur1Chen/AutoReel` |
| CI | [`.github/workflows/ci.yml`](../.github/workflows/ci.yml)：`js-tests` 跑 `test-events` / `test-host` / `test-client` / `test-plugin`，`kfocr-build` 跑 `cargo test`（`kfocr` + `tack-ocr`）与 `cargo build --release` |

## 2. 源码可构建（已完成）

原阻塞：[kfocr/Cargo.toml](../kfocr/Cargo.toml) 用 `path = "D:/AIworks/Tack/..."`，而 Tack 是作者自己
还在开发、**未完成也未公开**的项目，外部既 clone 不到、也拿不到那两个 crate。

四个备选里选了 **B（vendor 最小集）**，2026-11-18 已落地并验证：

| 项 | 结果 |
|---|---|
| [`third_party/tack-ocr`](../third_party/tack-ocr) | 原样拷贝 5 个 `.rs`（约 3.5k 行 / 130 KB），只重写 `Cargo.toml`（上游用 workspace 继承，这里内联版本号） |
| [`third_party/tack-core`](../third_party/tack-core) | 8 行 `lib.rs` + 原样 `punct.rs`（491 行 / 18 KB）。`tack-ocr` 只用到 `tack_core::punct` 的 6 个函数，整包两万多行的其余模块与 OCR 无关，没有搬；crate 名不变，`tack-ocr` 里的调用一行没改 |
| 许可 | `third_party/LICENSE-MIT`、`third_party/LICENSE-APACHE`（Tack 是 MIT OR Apache-2.0 双许可） |
| 构建 | `cargo build --release --offline` 通过，**1m43s** |
| 端到端 | 89 MB 素材 → 3 杀 / 2 段 / 14.2 MB，成片 SHA256 与当时的对拍基准逐字节一致（那份报告已在 0.3.0 删除，现在的复核方式见 §2.1） |
| 代价 | 仓库多约 164 KB；上游改动要手动同步（步骤见 [third_party/README.md](../third_party/README.md)） |

没选的三个：A（开源 Tack）等 Tack 做完再说；C（只发预编译）现在作为 Release 资产存在，但不作为
唯一来源（源码仍可自建）；D（重写 OCR）3–5 天不划算。

**以后 Tack 做完了**：删掉 `third_party/`，`kfocr/Cargo.toml` 换回外部依赖，`kfocr` 代码不用动：

```toml
tack-ocr  = { git = "https://github.com/Yur1Chen/Tack", rev = "<远端已推送的 40 位提交>" }
tack-core = { git = "https://github.com/Yur1Chen/Tack", rev = "<同一个提交>" }
```

切换时**必须 pin 到远端已推送的提交**——试过用本地 HEAD `9401a231…`，cargo 报
`upload-pack: not our ref`，就是因为那个提交还没推上去。

### 2.1 改一次判定 / 引擎之后怎么复核

0.3.0 之后没有第二个引擎可以逐字节对拍，"金样"由下面两件事承担：

1. **四路 A/B**（记录在 [CHANGELOG.md](../CHANGELOG.md) 0.3.0「一致性复核」）：同一条 2025.09.14
   素材（454 MB，2560×1440@60）分别用改前的 PS 引擎、改前的 JS 引擎、当前 CLI、当前插件全链路各跑
   一遍，四份成片 SHA-256 全是 `7EC27529…`，`kills.json` 除 `generatedAt` 外逐字节相同
   （5 杀 / 4 段 / 24.02s / 50.9 MB）；
2. **打包冒烟**：装 `dist/auto-reel-0.4.0.tgz` → `/autoreel/api/health` 全绿 → 用同一条素材真剪一条，
   成片 SHA-256 仍应以 `7EC27529` 开头（`2025.09.14`）或 `8DC3DE69` 开头（`2026.11.30`），`kills.json` 与上面一致。

不依赖录像与 OCR 的部分随时可跑：`node scripts/test-events.mjs`（合成用例）、
`node scripts/test-host.mjs`、`node scripts/test-client.mjs`、`node scripts/test-plugin.mjs`、`cargo test --offline --manifest-path kfocr/Cargo.toml`、`cargo test --offline --manifest-path kfocr/Cargo.toml -p tack-ocr`。

### 2.2 模型目录不再写死（已完成）

原来 [kfocr/src/main.rs](../kfocr/src/main.rs) 里有一行
`const DEFAULT_MODELS = r"D:\AIworks\Tack\target\release\models";`，对外的机器会直接落到一个不存在的路径。
2026-11-18 已改成"没有就报错并提示"，并把链路补齐：

| 位置 | 现在的行为 |
|---|---|
| `kfocr` | `--models` → `TACK_OCR_MODELS` → 报错（空字符串也当成没设）；目录不存在也报错并退出 2 |
| [scripts/highlight.mjs](../scripts/highlight.mjs) | `--models`，默认读 `TACK_OCR_MODELS`，缺了在起 ffmpeg 之前就报错；OCR 调用都带 `--models` |
| [plugin/index.js](../plugin/index.js) | 只认配置 `modelsDir` / 环境变量 / 包内 `models/`，去掉了指向作者机器的回落 |
| 文档 | README 用法一节说明"先设 `TACK_OCR_MODELS`"；[plugin/docs/DETAIL.md](../plugin/docs/DETAIL.md) 的依赖表同步 |

验证（同一条 89 MB 素材，成片按 §2.1 的方式核对）：

- `kfocr` 不带模型：报 `找不到 OCR 模型目录…`，退出码 2；`--models D:\nope`：报 `OCR 模型目录不存在`，退出码 2；
  `highlight.mjs` 不传模型：报错退出 1；改用环境变量则正常出片。

### 2.3 OCR 模型的再分发许可（已确认）

`det.rten`（9.9 MB）/ `rec.rten`（21.2 MB）/ `ppocrv6_dict.txt`（75 KB）来自 **PP-OCRv6 Small**
（PaddleOCR v3.7.0，2026-06-11 发布），权重许可为 **Apache-2.0**——2026-11-18 核实，依据与链接见
[THIRD_PARTY.md](../THIRD_PARTY.md) §2（官方模型卡 licence 徽章、PaddleOCR LICENSE、官方讨论区答复、
第三方同类转换件的处理方式）。

`.rten` 属于 Apache-2.0 允许的衍生格式，需要履行：

- 包内附 Apache-2.0 全文；
- 附 NOTICE（上游版权 + 我们做的修改：转成 `.rten`）；
- 不暗示上游背书。

`build-plugin.ps1` 已按此实现（含模型时自动带 `LICENSE-APACHE` / `NOTICE` / `THIRD_PARTY.md`）；
不想带模型仍可用 `-NoModels`（脚本注释里的实测值：2.2 MB）。

### 2.4 二进制怎么给

`bin/kfocr.exe`（5.3 MB）只存在于构建产物与 `dist/`（都不入库）。三种给法：

| 方式 | 说明 | 依赖 |
|---|---|---|
| Release 资产（推荐，0.3.0 用的就是它） | 每个 tag 附一个 `auto-reel-<ver>.tgz`，内含 exe 与模型 | 无 |
| Git LFS | 让 `git` 地址直装也能跑 | 用户装 git-lfs；pnpm 走 LFS 不稳 |
| CI 构建 | 每个 tag 在 Actions 里 `cargo build --release` 后打包 | 已无阻塞（源码可构建），`third_party/` 已入库 |

## 3. 从仓库地址装插件：三条路

`install_bundle` 的解析器只认四类 spec（见 `@deepseek-ai/dsh-plugin-manager` 的 `install-spec`）：
`registry` / 绝对路径 `path` / `git` 地址 / `tarball`（本地或 http(s)）。

**A. Release 资产 URL —— 推荐，也是"填地址即装"的唯一稳做法**

1. 打 tag 前先跑 `pwsh scripts/build-plugin.ps1`；
2. 把 `dist/auto-reel-<ver>.tgz` 传成 Release 资产，**同时传一份改名成 `auto-reel.tgz`**；
3. 用户填：`https://github.com/Yur1Chen/AutoReel/releases/latest/download/auto-reel.tgz`。

包是自包含的（engine + exe + models），装完 `/autoreel/api/health` 全绿；这条路**当前就能用**，不依赖 §2 的任何改动。

**B. git 地址直装 —— 只适合开发者**

- 形式：`github:Yur1Chen/AutoReel#<40 位提交>&path:/plugin`（管理器认 `path:` 子目录片段）。
- 障碍：装进 profile 的只有 `plugin/`，里面没有 `engine/`、`bin/`、`models/`；而
  [plugin/index.js](../plugin/index.js#L81-L94) 的回落指向 `<repo>/scripts`、`<repo>/kfocr/target/release`，
  装完都落在 `node_modules/@local` 下不存在的位置 → health 的 `script` / `ocr` / `models` 三项会红。
  要用这条路得先把 exe / 模型塞进包内（§2.3），建议不折腾。

**C. npm registry**

- 仓库里的 `plugin/package.json` 还带 `private: true`（`build-plugin.ps1` 只从**暂存副本**里删掉它）；
  包名 `@local` 发不了 npm，要换成真实 scope；
- 决定发 27.1 MB（含模型）还是 2.2 MB（`-NoModels`）；
- 用户填 `@yourscope/auto-reel@0.3.0`，还自带更新检查。

三条路共同前提（已完成）：`dsh.bundle.patch` 存在、`engines.dsh` 已声明、`files` 覆盖运行时文件。

## 4. 发版与仓库卫生

### 还要做

- **版本号**：只改 `plugin/package.json` 的 `version` 一处（当前 `0.4.0`）；`scripts/build-plugin.ps1`
  和 `plugin/index.js` 的 `VERSION` 都直接读它。
  每个版本在 [CHANGELOG.md](../CHANGELOG.md) 记一节，Release 正文直接引用。
- **首图（可选）**：想加就补一张工具卡片 / 面板截图；不加也不影响发布，README 已用文字说明卡片里能看到什么。
- **隐私**：`out/` 与 `presentation/out/` 已排除；[docs/ENGINE-NOTES.md](ENGINE-NOTES.md) 的实素材
  复核表里有真实玩家 ID（`乐邦詹士` 等），要更保守可脱敏。
- **示例路径**：README / [docs/PLUGIN-PLAN.md](PLUGIN-PLAN.md) 里多处 `D:\AIworks\...` 是作者机器路径，
  建议标注"示例"或换成 `<你的目录>`。

### 发布清单（0.4.0 的实际步骤，换版本号照抄）

```powershell
# 1. 只改版本号：plugin/package.json 的 version（当前 0.4.0）；
#    scripts/build-plugin.ps1 和 plugin/index.js 的 VERSION 都直接读它

# 2. 确认工作区干净、测试通过
node scripts\test-events.mjs; node scripts\test-host.mjs; node scripts\test-client.mjs; node scripts\test-plugin.mjs
cargo test --offline --manifest-path kfocr\Cargo.toml
cargo test --offline --manifest-path kfocr\Cargo.toml -p tack-ocr

# 3. 打包（需要模型目录：-Models 或 TACK_OCR_MODELS；没有模型就加 -NoModels）
pwsh scripts\build-plugin.ps1                 # → dist/auto-reel-0.4.0.tgz（约 34.5 MB）
tar -tzf dist\auto-reel-0.4.0.tgz | Select-String 'NOTICE|LICENSE|THIRD_PARTY'   # 许可抽查

# 4. 提交 + 打标签
git add -A; git commit -m "chore(release): 0.4.0"
git tag v0.4.0
git push origin main --tags

# 5. 建 Release，上传两个附件（第二个是稳定名，让 /releases/latest/download/auto-reel.tgz 永远指最新）
Copy-Item dist\auto-reel-0.4.0.tgz dist\auto-reel.tgz -Force
gh release create v0.4.0 dist\auto-reel-0.4.0.tgz dist\auto-reel.tgz `
  --title "0.4.0" --notes "见 CHANGELOG.md 的 0.4.0 一节"

# 6. 验证"填地址即装"（§2.1 的打包冒烟）
#    插件页 → 添加插件 → https://github.com/Yur1Chen/AutoReel/releases/latest/download/auto-reel.tgz
#    装完看 /autoreel/api/health 是否全绿，再真剪一条核对成片 SHA-256
```

### 已知坑

**从 `link:` 安装换成 tgz / Release URL 时，pnpm 会顺着 junction 删掉链接目标的内容。**
2026-11-18 实测：把 profile 的 `link:D:/AIworks/AutoReel/plugin` 换成 Release URL 后，
仓库里的 `plugin/` 被清空（11 个文件全没），`git restore -- plugin` 才恢复。
换装前先 `git status` 确认干净（或备份），或者在换装前先 `remove_bundle`。

**受限沙箱里 `git push` 需要一次完全权限。** 2026-12-01 实测：默认沙箱下 `git push` 报
`schannel: AcquireCredentialsHandle failed: SEC_E_NO_CREDENTIALS`（拿不到 Windows 凭据存储），
换 `http.sslBackend=openssl` 后卡在证书校验，改用 `credential.helper` 又因为 `sh.exe` 起不来
（`couldn't create signal pipe, Win32 error 5`）落回交互式提示；同一条命令加完全权限即成功。
推完记得确认 `git ls-remote --tags origin` 能看到新标签。

### 开发期：用源码目录（link）调试

不想每改一行就打一次包时，让 profile 直接指向仓库里的 `plugin/`
（`install_bundle` 不接受同名覆盖，所以先 remove 再装）：

```
plugin_manager  remove_bundle   @local/auto-reel
plugin_manager  install_bundle  D:\AIworks\AutoReel\plugin
```

装完 profile 的 `node_modules/@local/auto-reel` 是指向 `plugin/` 的 junction，
改代码不用再打包。两个必须知道的点：

1. **源码树里没有 `models/`**（那是打包时复制进 `dist/stage/package/` 的）。要在 profile 的
   `cordis.patch.yml` 给 `auto-reel` 行补一项，否则 `/autoreel/api/health` 的 `models` 是 false：

   ```yaml
   - id: auto-reel
     name: "@local/auto-reel"
     config:
       modelsDir: "D:/AIworks/AutoReel/dist/stage/package/models"
   ```

2. **改完 Host 代码要重挂插件才生效**：`set_bundle enabled=false` → `true`（或重启 DSH）；
   `client.js` 的改动还要刷新页面。如果 `/autoreel/api/health` 的 `checks.script` / `checks.ocr`
   报"不存在"，多半是 realpath 没落到仓库目录（0.3.0 已按 realpath 还原，见 CHANGELOG「面板」）。

测完要回到 tgz 发布时，先提交再换装（见上面的 junction 坑）。

## 5. 需要拍板

1. ~~Tack 怎么办~~ **已定**：走 B（vendor 最小集），源码已可构建（§2）；A 等 Tack 成熟后切换。
2. ~~模型能不能随包再分发~~ **已确认**：Apache-2.0，可随包分发，打包自动带 `LICENSE-APACHE` / `NOTICE` / `THIRD_PARTY.md`（§2.3）。
3. **发不发 npm**：目前没发；发 → 去掉 `private`、换真实 scope（§3C）。
4. **接受 Windows-only 吗**：当前实现依赖 `explorer`、`.exe`、`%LOCALAPPDATA%`；0.3.0 没有变化。
5. ~~仓库坐标~~ **已定**：`Yur1Chen/AutoReel`，`repository` / `homepage` / `bugs` 与 README 的示例 URL 都指向它。

## 附：已验证的事实

- `install_bundle` 的 spec 只有 registry / path / git / tarball 四类；http(s) 且以 `.tgz`/`.tar.gz`
  结尾才算 tarball，**GitHub 的源码归档 `archive/refs/tags/*.tar.gz` 不算**（里面没有插件包的 `package.json` 结构）。
- 安装时会读 `engines.dsh` 校验 DSH 版本；git/tarball 装完才检查，装的包必须自己声明 `dsh.bundle.patch`；
  git spec 的固定形式是 `#<40 位提交>&path:/子目录`，且提交必须在远端存在。
- 2026-12-29 核对：`gh release view v0.4.0` 的两个资产 `auto-reel-0.4.0.tgz` 与 `auto-reel.tgz`
  字节数相同（36,127,931），`digest` 均为 `sha256:6dbbd0437acd60d135368dc680135be0b7c13fed403faaa6fb91698d0cefd15f`。
- 2026-12-29 核对：`v0.4.0` 对 `2026.11.30 - 22.54.29.03.DVR.mp4` 跑 `full`、`hybrid`、`--no-crop`
  均得出 `乐邦詹士` / 5 杀 / 5 段 / 25.02s / 57.9 MB，成片 SHA-256 均为 `8DC3DE69EA41`。
- 2026-12-01 核对：`gh release view v0.3.2` 的两个资产 `auto-reel-0.3.2.tgz` 与 `auto-reel.tgz`
  字节数相同（28,416,891），`digest` 均为 `sha256:28782bc798e1aa921384a06137f056ef27d3c0c6d888e5be5b641873f2d14160`。
- 2026-12-01 核对：`v0.3.2` 的打包冒烟改用「解包后直接跑包内引擎」——`dist/auto-reel-0.3.2.tgz`
  里的 `engine/` + `bin/kfocr.exe` + `models/` 对 2026.11.30 素材跑出 5 杀 / 5 段 / 25.02s，
  成片 SHA-256 `8DC3DE69…`，与仓库 CLI 及插件工具链路逐字节一致。
- 2026-11-30 核对：`gh release view v0.3.0` 的两个资产是 `auto-reel-0.3.0.tgz` 与 `auto-reel.tgz`，字节数相同（28,412,677）。
- 2026-11-18 实测：受限沙箱里 cargo 无法写 `~/.cargo`、也无法建立 TLS，所以**改依赖/拉包这一步需要一次性完全权限**；单纯 `cargo build`（依赖已缓存时）不受影响。
