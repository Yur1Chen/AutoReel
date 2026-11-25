#!/usr/bin/env node
/**
 * scripts/highlight.mjs —— scripts/highlight.ps1 的 JS 版（引擎 JS 化，docs/PLUGIN-PLAN.md §11）。
 *
 * 一步从 NVIDIA 即时回放剪出击杀集锦：抽帧 → OCR → 重建击杀事件 → 切片 → 拼接。
 *
 * 输出只保留成片：默认写到 out/<素材名>/highlight_reel.mp4，并在旁边留两份侧车文件——
 * kills.json（每杀的时间/受害者/段号、tier、本机 ID）与 poster.jpg（封面，取自场景切换帧）。
 * 作品库/海报墙只读这两份，不必重新分析成片。
 * 中间产物（抽帧、OCR 结果、切片）默认放在系统临时目录，跑完自动删除；
 * 需要复用或排查时加 --keep-work，并把 --work 指到一个想保留的目录。
 *
 * 判定逻辑全部在 scripts/lib/events.mjs（与 events.ps1 逐函数对应）；
 * 外部进程只有 ffmpeg / ffprobe / kfocr，参数与 PS 版逐条一致，所以成片应当逐字节一致。
 *
 * 用法：
 *   node scripts/highlight.mjs --source "<...>.DVR.mp4" --release
 *   node scripts/highlight.mjs --source ... --local-id 乐邦詹士 --release --machine
 *
 * 参数（对应 highlight.ps1 的 -Source / -LocalId / ...）：
 *   --source <文件>        源录像
 *   --local-id <id>        本机玩家 ID，默认 auto（行首黄框推断）
 *   --scan-fps <n>         扫描帧率，默认 2
 *   --pre <秒>             击杀前留几秒，默认 3.5（0–10）
 *   --post <秒>            击杀后留几秒，默认 1.5（0–10）
 *   --ocr <exe>            kfocr 路径，默认 <repo>/kfocr/target/{release|debug}/kfocr.exe
 *   --models <目录>        OCR 模型目录；默认取环境变量 TACK_OCR_MODELS，都没有就报错
 *   --out <目录>           成片目录，默认 <repo>/out/<素材名>
 *   --work <目录>          中间产物目录，默认 <系统临时目录>/AutoReel/<素材名>
 *   --reuse                复用已有抽帧与 OCR 结果（需配合 --keep-work）
 *   --legacy-extract       每个槽位各解码一遍（旧实现，用于 A/B）
 *   --release              用 release 版 kfocr
 *   --single-ocr           每帧一个进程（旧实现，用于 A/B）
 *   --chunk-size <n>       批处理每多少次调用一个进程，默认 60
 *   --keep-work            跑完不删中间产物
 *   --machine              stdout 只输出 `HC <json>` 事件行，人读信息走 stderr
 *   --roi "x,w,h,y1,y2,y3" 击杀条 ROI override（源视频像素），默认 auto
 *
 * 速度相关（详见 docs/BENCHMARKS.md 的实测结论，都是可关的开关，默认保持既有行为）：
 *   --extract <full|keyframe>  抽帧策略。full=整片解码后按 fps 取样（默认，帧级精确）；
 *                              keyframe=GOP 允许时只解关键帧（快 7×，但取样帧可能相差
 *                              最多一个取样间隔，成片时间戳同样有这点偏差）
 *   --hwaccel <off|auto|cuda|d3d11va> 硬解。默认 auto：只在 --extract keyframe 下探测
 *                              （那里硬解有 7× 收益）；full 模式即使 auto 也退回软解
 *                              （整片硬解更慢，且像素与软解不完全一致）
 *   --encoder <libx264|nvenc|auto> 切片编码器，默认 libx264（与 PS 引擎逐字节一致）；
 *                              nvenc 快约 1.4×，但同画质文件大约 1.8×
 *   --fast-copy                切片走 -c copy 无损直剪（快到 0.2s，段落首尾对齐到关键帧，
 *                              间隔 0.5s 的素材误差 ≤0.5s）
 *   --cut-jobs <n>             切片并发数，默认 1（实测 4 路只快 0.2s：x264 已经吃满核心）
 *   --no-prefilter             kfocr 前置空槽过滤（A/B 用，关掉会慢很多）
 *   --no-dedup                 kfocr 帧间去重（A/B 用）
 *   --ocr-jobs <n>             同时跑 n 个 kfocr 分块进程，默认 auto（核数/4，最多 4）
 */

import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  autoLocalId,
  dropUnmarkedHits,
  highlightSegments,
  killEvents,
  markerChannelUsable,
  mergeVariantEvents,
  normalizeKillText
} from './lib/events.mjs'
import { cleanupCapture, runProcess } from './lib/proc.mjs'
import { roiFor } from './lib/roi.mjs'
import { psRound } from './lib/round.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.dirname(HERE)

// ── 参数解析 ────────────────────────────────────────────────────
function parseArgs (argv) {
  const opts = {
    source: undefined,
    localId: 'auto',
    scanFps: 2,
    pre: 3.5,
    post: 1.5,
    ocr: undefined,
    work: undefined,
    out: undefined,
    reuse: false,
    legacyExtract: false,
    release: false,
    singleOcr: false,
    chunkSize: 60,
    keepWork: false,
    machine: false,
    roi: 'auto',
    ffmpeg: 'ffmpeg',
    ffprobe: 'ffprobe',
    extract: 'full',
    hwaccel: 'auto',
    encoder: 'libx264',
    fastCopy: false,
    cutJobs: 1,
    ocrJobs: 0, // 0 = auto（按核数决定并发分块数）
    prefilter: true,
    dedup: true
  }
  const takesValue = {
    '--source': 'source',
    '--local-id': 'localId',
    '--scan-fps': 'scanFps',
    '--pre': 'pre',
    '--post': 'post',
    '--ocr': 'ocr',
  '--models': 'models',
    '--work': 'work',
    '--out': 'out',
    '--chunk-size': 'chunkSize',
    '--roi': 'roi',
    '--ffmpeg': 'ffmpeg',
    '--ffprobe': 'ffprobe',
    '--extract': 'extract',
    '--hwaccel': 'hwaccel',
    '--encoder': 'encoder',
    '--cut-jobs': 'cutJobs',
    '--ocr-jobs': 'ocrJobs'
  }
  const flags = {
    '--reuse': 'reuse',
    '--legacy-extract': 'legacyExtract',
    '--release': 'release',
    '--single-ocr': 'singleOcr',
    '--keep-work': 'keepWork',
    '--machine': 'machine',
    '--fast-copy': 'fastCopy'
  }
  const numbers = new Set(['--scan-fps', '--chunk-size', '--pre', '--post', '--cut-jobs', '--ocr-jobs'])
  const offFlags = { '--no-prefilter': 'prefilter', '--no-dedup': 'dedup' }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (takesValue[a]) {
      const v = argv[++i]
      if (v === undefined) throw new Error(`${a} 缺少参数`)
      opts[takesValue[a]] = numbers.has(a) ? Number(v) : v
    } else if (flags[a]) {
      opts[flags[a]] = true
    } else if (offFlags[a]) {
      opts[offFlags[a]] = false
    } else if (a === '-h' || a === '--help') {
      console.log('用法见文件头注释：node scripts/highlight.mjs --source <录像> [--release]')
      process.exit(0)
    } else {
      throw new Error(`未知参数: ${a}`)
    }
  }
  if (!opts.source) throw new Error('缺少 --source <源录像>')
  if (!['full', 'keyframe'].includes(opts.extract)) throw new Error(`--extract 需要 full 或 keyframe（收到 ${opts.extract}）`)
  if (!['off', 'auto', 'cuda', 'd3d11va'].includes(opts.hwaccel)) throw new Error(`--hwaccel 需要 off / auto / cuda / d3d11va（收到 ${opts.hwaccel}）`)
  if (!['libx264', 'nvenc', 'qsv', 'amf', 'auto'].includes(opts.encoder)) throw new Error(`--encoder 需要 libx264 / nvenc / qsv / amf / auto（收到 ${opts.encoder}）`)
  if (!Number.isFinite(opts.scanFps) || opts.scanFps <= 0) throw new Error('--scan-fps 需要大于 0 的数字')
  if (!Number.isInteger(opts.chunkSize) || opts.chunkSize < 1) throw new Error('--chunk-size 需要正整数')
  if (!Number.isInteger(opts.cutJobs) || opts.cutJobs < 1) throw new Error('--cut-jobs 需要正整数')
  if (!Number.isInteger(opts.ocrJobs) || opts.ocrJobs < 0) throw new Error('--ocr-jobs 需要正整数')
  return opts
}

const opts = parseArgs(process.argv.slice(2))

// ── 输出：人读信息 vs 机器事件 ──────────────────────────────────
// --machine 时 stdout 必须干净（只有 HC 行），否则插件解析会被日志污染。
function note (text = '') {
  if (opts.machine) process.stderr.write(`${text}\n`)
  else process.stdout.write(`${text}\n`)
}

function emit (name, data = {}) {
  if (!opts.machine) return
  process.stdout.write(`HC ${JSON.stringify({ ev: name, ...data })}\n`)
}

// ── 外部进程：见 lib/proc.mjs（用临时文件收输出，避开沙箱的管道限制）────────
async function exists (p) {
  try { await fs.access(p); return true } catch { return false }
}

async function ensureDir (p) {
  await fs.mkdir(p, { recursive: true })
}

// ── 击杀条 ROI：按源视频规格自适应（见 lib/roi.mjs）────────────────
async function probeMedia (file) {
  const { stdout } = await runProcess(opts.ffprobe, [
    '-v', 'error', '-select_streams', 'v:0',
    '-show_entries', 'stream=width,height,avg_frame_rate',
    '-of', 'default=nw=1', file
  ])
  let width = 0
  let height = 0
  let fps = 60
  for (const line of stdout.split(/\r?\n/)) {
    let m
    if ((m = /^width=(\d+)/.exec(line))) width = Number(m[1])
    else if ((m = /^height=(\d+)/.exec(line))) height = Number(m[1])
    else if ((m = /^avg_frame_rate=(\d+)\/(\d+)/.exec(line)) && Number(m[2]) > 0) fps = Math.trunc(Number(m[1]) / Number(m[2]))
  }
  if (width <= 0 || height <= 0) throw new Error(`无法读取视频分辨率（ffprobe 失败）: ${file}`)
  return { width, height, fps }
}

// ── 抽帧策略探测（docs/BENCHMARKS.md §抽帧）───────────────────────
// 击杀条一行停留 4–5s，所以「每秒 ≥1 个关键帧」就足以覆盖它：只解 I 帧能把解码量降到
// 1/GOP，代价是取样帧与 fps 网格最多差一个 GOP 间隔（时间戳同理）。
// 只读前 12 秒的包标记来估计 GOP，不必扫全片。
async function probeGop (file) {
  const { stdout } = await runProcess(opts.ffprobe, [
    '-v', 'error', '-select_streams', 'v:0', '-read_intervals', '%+12',
    '-show_entries', 'packet=flags,pts_time', '-of', 'csv=p=0', file
  ])
  const keys = []
  for (const line of stdout.split(/\r?\n/)) {
    if (!line) continue
    const parts = line.split(',')
    if (!parts.some(p => p.includes('K'))) continue
    const t = parts.map(Number).find(n => Number.isFinite(n))
    if (t !== undefined) keys.push(t)
  }
  if (keys.length < 8) return { gop: Number.POSITIVE_INFINITY, keys: keys.length }
  const gaps = []
  for (let i = 1; i < keys.length; i++) gaps.push(keys[i] - keys[i - 1])
  gaps.sort((a, b) => a - b)
  return { gop: gaps[Math.floor(gaps.length / 2)], keys: keys.length }
}

// 硬解能不能用：用真实的「硬件帧 fps + hwdownload」链路解 2 帧验证，比查 `-hwaccels` 可靠。
// 关键点：把 fps 放在 hwdownload 之前，只把每秒 scanFps 帧拷回内存，PCIe 带宽降 30 倍。
function hwOutputFmt (kind) {
  return kind === 'd3d11va' ? 'd3d11' : kind
}

async function probeHwaccel (kind, file, scanFps = 2) {
  try {
    await runProcess(opts.ffmpeg, [
      '-v', 'error', '-hwaccel', kind, '-hwaccel_output_format', hwOutputFmt(kind),
      '-i', file, '-vf', `fps=${scanFps},hwdownload,format=nv12`, '-frames:v', '2', '-f', 'null', '-'
    ])
    return true
  } catch {
    return false
  }
}

// 封面取哪一帧：直接取最高连杀段里的击杀瞬间（无需二次解码整条成片）。
function pickPosterTimeFromKills (kills, segList, duration) {
  const fallback = Math.max(0.3, Math.min(3.4, duration * 0.45))
  if (!Array.isArray(kills) || kills.length === 0) return fallback
  let bestSeg = null
  if (Array.isArray(segList) && segList.length > 0) {
    bestSeg = segList.reduce((a, b) => (b.kills > a.kills ? b : a), segList[0])
  }
  const pool = bestSeg ? kills.filter(k => k.segment === bestSeg.index && Number.isFinite(k.timeInReel)) : []
  const valid = pool.length > 0 ? pool : kills.filter(k => Number.isFinite(k.timeInReel))
  if (valid.length === 0) return fallback
  const chosen = valid[Math.floor((valid.length - 1) / 2)]
  return Math.max(0.2, Math.min(Math.max(0.2, duration - 0.15), chosen.timeInReel - 0.15))
}

async function main () {
  const source = path.resolve(opts.source)
  let ocrExe = opts.ocr
  if (!ocrExe) {
    ocrExe = path.join(ROOT, 'kfocr', 'target', opts.release ? 'release' : 'debug', 'kfocr.exe')
  }
  if (!(await exists(source))) throw new Error(`源录像不存在: ${source}`)
  if (!(await exists(ocrExe))) throw new Error(`OCR 可执行文件不存在: ${ocrExe}  （先 cargo build --offline）`)

  // 模型目录：--models > TACK_OCR_MODELS，都没有就报错（不再回落到作者机器的路径）
  const modelsArg = opts.models || process.env.TACK_OCR_MODELS
  if (!modelsArg) {
    throw new Error('缺少 OCR 模型目录：用 --models <目录> 或环境变量 TACK_OCR_MODELS 指定'
      + '（目录里需 det.rten / rec.rten / ppocrv6_dict.txt，见 THIRD_PARTY.md）')
  }
  const modelsDir = path.resolve(modelsArg)
  if (!(await exists(modelsDir))) throw new Error(`OCR 模型目录不存在: ${modelsDir}`)

  // 素材名：去掉 "Valorant " 前缀和 ".DVR" 后缀，作为输出目录名
  const stem = path.basename(source, path.extname(source)).replace(/^Valorant\s+/, '').replace(/\.DVR$/i, '')
  const outDir = opts.out ? path.resolve(opts.out) : path.join(ROOT, 'out', stem)
  // 中间产物默认进系统临时目录：用户只需要成片，这些文件不该出现在 out/ 里
  const workDir = opts.work ? path.resolve(opts.work) : path.join(os.tmpdir(), 'AutoReel', stem)

  const PRE = opts.pre
  const POST = opts.post
  if (!Number.isFinite(PRE) || !Number.isFinite(POST) || PRE < 0 || POST < 0 || PRE > 10 || POST > 10) {
    throw new Error(`--pre / --post 需要 0–10 的秒数（收到 pre=${opts.pre} post=${opts.post}）`)
  }
  const MERGE = PRE + POST
  const MAXSEG = 12.0
  const started = Date.now()
  const elapsed = () => psRound((Date.now() - started) / 1000, 1)

  const media = await probeMedia(source)
  const roi = roiFor(media.width, media.height)
  let { x: slotX, w: slotW, h: slotH, slots, profile: roiProfile } = roi

  // 显式覆盖：--roi "x,w,h,y1,y2,y3"
  if (opts.roi && opts.roi !== 'auto') {
    const p = opts.roi.split(',').map(s => Number(s.trim()))
    if (p.length < 6 || p.some(Number.isNaN)) throw new Error(`--roi 需要 6 个整数: x,w,h,y1,y2,y3（收到: ${opts.roi}）`)
    slotX = p[0]; slotW = p[1]; slotH = p[2]; slots = [p[3], p[4], p[5]]
    roiProfile = 'explicit'
  }

  emit('media', {
    width: media.width,
    height: media.height,
    fps: media.fps,
    scale: psRound(roi.scale, 4),
    profile: roiProfile,
    roi: { x: slotX, w: slotW, h: slotH, slots }
  })

  // ── 1/4 抽帧 ─────────────────────────────────────────────────
  emit('stage', { name: 'extract', pct: 0, text: `抽帧 fps=${opts.scanFps}` })

  const reuse = opts.reuse && (await exists(path.join(workDir, 'slots')))
  if (reuse) {
    note(`[0/4] --reuse：沿用 ${workDir} 下已有的抽帧与 OCR 结果`)
  } else {
    await fs.rm(workDir, { recursive: true, force: true })
  }
  // clips 每次都要重建：--reuse 只复用抽帧与 OCR，切片必须重新生成，否则上一轮的旧片段会残留
  await fs.rm(path.join(workDir, 'clips'), { recursive: true, force: true })
  await ensureDir(path.join(workDir, 'slots'))
  await ensureDir(path.join(workDir, 'clips'))

  note(`[1/4] 抽帧 fps=${opts.scanFps}（单次解码 + split=${slots.length}，文档 §8.2）...`)
  if (opts.reuse && (await exists(path.join(workDir, 'slots', '0', '0001.png')))) {
    note('   复用已有抽帧')
    emit('progress', { pct: 10, text: '复用已有抽帧' })
  } else {
    const slotDirs = slots.map((_, s) => path.join(workDir, 'slots', String(s)))
    const resetSlots = async () => {
      for (const d of slotDirs) {
        await fs.rm(d, { recursive: true, force: true })
        await ensureDir(d)
      }
    }
    const countFrames = async () => {
      let n = 0
      for (const d of slotDirs) {
        try { n += (await fs.readdir(d)).filter(x => x.toLowerCase().endsWith('.png')).length } catch {}
      }
      return n
    }

    // 策略：默认整片解码（帧级精确）。keyframe 只在 GOP 够密时才值得，
    // 而且此时硬解才有意义（软解跳帧仍要付整片 demux 的代价，但省下全部解码）。
    let extractMode = opts.extract
    let hw = opts.hwaccel
    if (extractMode === 'keyframe') {
      const { gop, keys } = await probeGop(source)
      const maxGop = 1.25 / opts.scanFps
      if (!Number.isFinite(gop) || gop > maxGop) {
        extractMode = 'full'
        note(`   !! --extract keyframe 不适用：GOP≈${Number.isFinite(gop) ? gop.toFixed(2) : '未知'}s`
          + ` > 取样间隔 ${(1 / opts.scanFps).toFixed(2)}s（采样点 ${keys} 个），回退整片解码`)
      } else {
        note(`   keyframe 模式：GOP≈${gop.toFixed(2)}s（采样点 ${keys} 个），只解关键帧`)
      }
    }

    if (!opts.legacyExtract && hw === 'auto') {
      // 只有 keyframe 模式值得硬解；整片解码（full）在 BENCHMARKS 里实测比软解慢，
      // 而且硬解的像素与软解不完全一致（JS 与 PS 会抽出不同的帧），所以 auto 在 full 下退回 off。
      hw = 'off'
      if (extractMode === 'keyframe') {
        for (const kind of ['cuda', 'd3d11va']) {
          if (await probeHwaccel(kind, source, opts.scanFps)) { hw = kind; break }
        }
      }
    }

    // 依次尝试「理想配置 → 退化配置」：硬解/跳帧失败都要能自动回退，别让用户直面黑屏
    const t0 = Date.now()
    const attempts = []
    if (opts.legacyExtract) {
      attempts.push({ mode: 'legacy', hw: 'off' })
    } else if (extractMode === 'keyframe') {
      if (hw !== 'off') attempts.push({ mode: 'keyframe', hw })
      attempts.push({ mode: 'keyframe', hw: 'off' })
      attempts.push({ mode: 'full', hw: 'off' })
    } else {
      if (hw !== 'off') attempts.push({ mode: 'full', hw })
      attempts.push({ mode: 'full', hw: 'off' })
    }

    // 单次解码 + split=N，每条分支只裁自己那条 ROI；硬解版先 fps 再 hwdownload，避免拷回全量 60fps 显存帧
    const branches = slots.map((_, i) => `[b${i}]`)
    const cropLines = slots.map((y, s) => `${branches[s]}crop=${slotW}:${slotH}:${slotX}:${y}[s${s}]`)
    const fgFile = path.join(workDir, 'fg.txt')
    const fgHwFile = path.join(workDir, 'fg_hw.txt')
    await fs.writeFile(fgFile, [`fps=${opts.scanFps},split=${slots.length}${branches.join('')}`, ...cropLines].join(';'), 'ascii')
    await fs.writeFile(fgHwFile, [`fps=${opts.scanFps},hwdownload,format=nv12,split=${slots.length}${branches.join('')}`, ...cropLines].join(';'), 'ascii')
    const mapArgs = []
    for (let s = 0; s < slots.length; s++) {
      // 中间帧关闭 PNG zlib 压缩，省掉 720 次压缩与解压（无损且更快）
      mapArgs.push('-map', `[s${s}]`, '-compression_level', '0', path.join(workDir, 'slots', String(s), '%04d.png'))
    }

    let usedAttempt = null
    for (const attempt of attempts) {
      await resetSlots()
      try {
        if (attempt.mode === 'legacy') {
          // 旧实现：每个槽位各跑一次 ffmpeg，每次都完整解码整片
          for (let s = 0; s < slots.length; s++) {
            await runProcess(opts.ffmpeg, [
              '-y', '-v', 'error', '-i', source,
              '-vf', `fps=${opts.scanFps},crop=${slotW}:${slotH}:${slotX}:${slots[s]}`,
              '-compression_level', '0',
              path.join(workDir, 'slots', String(s), '%04d.png')
            ])
          }
        } else {
          const useHw = attempt.hw !== 'off'
          const hwArgs = useHw ? ['-hwaccel', attempt.hw, '-hwaccel_output_format', hwOutputFmt(attempt.hw)] : []
          const skipArgs = attempt.mode === 'keyframe' ? ['-skip_frame', 'nokey'] : []
          await runProcess(opts.ffmpeg, [
            '-y', '-v', 'error', ...hwArgs, ...skipArgs, '-i', source,
            '-/filter_complex', useHw ? fgHwFile : fgFile, ...mapArgs
          ])
        }
        if ((await countFrames()) > 0) { usedAttempt = attempt; break }
        note(`   !! ${attempt.mode}${attempt.hw !== 'off' ? `+${attempt.hw}` : ''} 没有产出帧，换下一种配置`)
      } catch (err) {
        note(`   !! ${attempt.mode}${attempt.hw !== 'off' ? `+${attempt.hw}` : ''} 失败（${String(err.message).split('\n')[0]}），换下一种配置`)
      }
    }
    if (!usedAttempt) throw new Error('抽帧失败：所有解码配置都没产出帧')

    const extractSeconds = (Date.now() - t0) / 1000
    const frames = await countFrames()
    note(`   抽帧耗时 ${extractSeconds.toFixed(2)}s（${frames} 张，模式 ${usedAttempt.mode}${usedAttempt.hw !== 'off' ? ` + 硬解 ${usedAttempt.hw}` : ''}）`)
    emit('progress', { pct: 10, text: `抽帧完成 ${extractSeconds.toFixed(1)}s` })
  }

  // ── 2/4 OCR ──────────────────────────────────────────────────
  note('[2/4] OCR ...')
  note(`   引擎: ${ocrExe}`)
  note(`   模型: ${modelsDir}`)
  // 缓存的是「所有识别到的行」（未按 ID 过滤），这样 --local-id auto 和换 ID 重跑都不用重跑 OCR
  const rowsFile = path.join(workDir, 'rows.json')
  const markerMap = new Map()
  let rows
  if (opts.reuse && (await exists(rowsFile))) {
    const parsed = JSON.parse((await fs.readFile(rowsFile, 'utf8')).replace(/^\uFEFF/, ''))
    rows = Array.isArray(parsed) ? parsed : [parsed]
    note(`   复用 rows.json，识别到 ${rows.length} 行`)
    emit('progress', { pct: 65, text: `复用 OCR 结果 ${rows.length} 行` })
  } else {
    const swOcr = Date.now()
    rows = []
    let scanned = 0

    // 帧元数据：路径 -> (slot, t)
    const frameMeta = new Map()
    const paths = []
    for (let s = 0; s < slots.length; s++) {
      const dir = path.join(workDir, 'slots', String(s))
      const names = (await fs.readdir(dir)).filter(n => n.toLowerCase().endsWith('.png')).sort()
      for (const name of names) {
        const full = path.join(dir, name)
        frameMeta.set(full, { slot: s, t: (Number.parseInt(path.basename(name, '.png'), 10) - 1) / opts.scanFps })
        paths.push(full)
      }
    }

    const addRow = (file, tsvLine) => {
      const p = tsvLine.split('\t')
      if (p.length < 7) return
      const m = frameMeta.get(file)
      if (!m) return
      rows.push({ t: psRound(m.t, 2), slot: m.slot, text: p[6], score: Number(p[5]), path: file })
    }

    // kfocr 的前置过滤/去重默认开着（空槽不推理、连续同帧复用上一次结果）。
    // 关掉只用于 A/B：两者都不改变「有文本的帧」的识别结果，只省掉推理次数。
    // 带上 --with-marker 0.5：新版 kfocr 同趟输出 M 行，免去第二次解码。
    // 旧版 kfocr 不认这个 flag，会把它和 0.5 当成两个图片路径（多两条 [skip]，结果行不受影响），
    // 随后走下面的 --marker 兜底；如果连 --marker 也不支持，会明确报错让人重建 kfocr。
    const ocrFlags = ['--quiet', '--models', modelsDir, '--with-marker', '0.5']
    if (!opts.prefilter) ocrFlags.push('--no-prefilter')
    if (!opts.dedup) ocrFlags.push('--no-dedup')
    const filterStats = { ran: 0, skipped: 0, empty: 0, dup: 0 }

    if (opts.singleOcr) {
      // 每帧一次进程（旧实现，用于 A/B 对比）
      for (const file of paths) {
        scanned++
        const { stdout } = await runProcess(ocrExe, ['--models', modelsDir, file])
        for (const line of stdout.split(/\r?\n/)) if (line) addRow(file, line)
      }
    } else {
      // 批量：路径写进清单，一次进程内处理，模型只加载一次。
      // 但单个长进程会随时间劣化（实测 720 帧一次跑 126-133ms/帧，拆成 6×120 只要 90ms/帧），
      // 所以按 chunkSize 分段调用。
      scanned = paths.length
      const chunkCount = Math.ceil(paths.length / opts.chunkSize)
      // 并发跑多个分块进程：单个 kfocr 实例只喂 60 张（批长拐点），此时进程内并行度用不满，
      // 多进程才吃得下 CPU。实测 720 帧（过滤后 ~160 张推理）：1 路 13.2s → 4 路 3.8s，
      // 且成片逐字节不变（rows 会按 (slot,t) 重排，判定不受调度顺序影响）。
      const autoJobs = Math.max(1, Math.min(4, Math.floor((os.availableParallelism?.() ?? os.cpus().length) / 4)))
      const jobs = Math.max(1, Math.min(opts.ocrJobs || autoJobs, chunkCount))
      let next = 0
      let finished = 0
      const worker = async () => {
        for (;;) {
          const c = next++
          if (c >= chunkCount) return
          const from = c * opts.chunkSize
          const to = Math.min(paths.length - 1, from + opts.chunkSize - 1)
          const chunkPaths = paths.slice(from, to + 1)
          const listFile = path.join(workDir, `ocr_list_${c}.txt`)
          await fs.writeFile(listFile, chunkPaths.join('\n'), 'utf8')
          const { stdout, stderr } = await runProcess(ocrExe, [...ocrFlags, '--list', listFile])
          let cur = null
          for (const line of stdout.split(/\r?\n/)) {
            if (!line) continue
            if (line.startsWith('F\t')) { cur = line.slice(2); continue }
            // M 行：分值在前、路径在最后（路径里允许有 TAB，所以只切前两个字段）
            if (line.startsWith('M\t')) {
              const rest = line.slice(2)
              const tab = rest.indexOf('\t')
              if (tab > 0) {
                const score = Number(rest.slice(0, tab))
                const file = rest.slice(tab + 1)
                if (file && Number.isFinite(score)) markerMap.set(file, score)
              }
              continue
            }
            // kfocr 只在批处理（>1 张）时输出 F 分组行；分块正好剩 1 张时行没有归属，
            // 以前会被整块丢掉（--chunk-size 1 时全丢），这里用本块的唯一路径兜底。
            if (!cur) {
              if (chunkPaths.length !== 1) continue
              cur = chunkPaths[0]
            }
            addRow(cur, line)
          }
          // 每个分块进程各报一条汇总（推理/跳过张数），这里加起来，避免只显示最后一块
          for (const m of stderr.matchAll(/^\[filter\] 推理 (\d+) 张  跳过 (\d+) 张（空槽 (\d+) \/ 帧间重复 (\d+)）/gm)) {
            filterStats.ran += Number(m[1])
            filterStats.skipped += Number(m[2])
            filterStats.empty += Number(m[3])
            filterStats.dup += Number(m[4])
          }
          finished++
          const done = Math.min(finished * opts.chunkSize, paths.length)
          const pct = 10 + 55.0 * done / Math.max(1, paths.length)
          emit('progress', { pct: psRound(pct, 1), text: `OCR ${done}/${paths.length}` })
        }
      }
      await Promise.all(Array.from({ length: jobs }, worker))
      // 并发时行序由到达顺序决定，而这会影响「自动推断本机 ID」的平票结果；
      // 按 (slot, t) 排一遍就回到 PS 引擎的遍历顺序，两个引擎才能稳定给出同一个 ID。
      rows.sort((a, b) => (a.slot - b.slot) || (a.t - b.t))
    }

    await fs.writeFile(rowsFile, JSON.stringify(rows, null, 2), 'utf8')
    const ocrSeconds = (Date.now() - swOcr) / 1000
    note(`   识别 ${scanned} 张，得到 ${rows.length} 行文本，OCR 耗时 ${ocrSeconds.toFixed(1)}s（${Math.round((ocrSeconds * 1000) / Math.max(1, scanned))}ms/张，按全量帧数折算）`)
    if (filterStats.skipped > 0) {
      note(`   前置过滤：推理 ${filterStats.ran} 张，跳过 ${filterStats.skipped} 张`
        + `（空槽 ${filterStats.empty} / 帧间重复 ${filterStats.dup}）`)
    }
    emit('progress', { pct: 65, text: `OCR 完成 ${scanned} 张 / ${rows.length} 行，${ocrSeconds.toFixed(1)}s` })
  }

  // ── 行首金框：既用来推断本机 ID，也用来逐行否决（BUGS #1 / TODO #1）─────────
  // 本机玩家的头像框是淡黄色：「出现在行首」= 这次击杀是本机打的，「出现在行尾」= 本机被杀。
  // 敌方红框、队友青框都不命中这套颜色判据，所以它是「本机 ID 在杀手位」的直接证据，
  // 比文本顺序可靠。kfocr --marker 只做像素采样（不加载模型），对「有文本的行」全量算一次。
  emit('stage', { name: 'detect', pct: 65, text: '重建击杀事件' })
  const markerPaths = [...new Set(rows.filter(r => r.text && r.path).map(r => r.path))]
  const missingMarkerPaths = markerPaths.filter(p => !markerMap.has(p))
  if (missingMarkerPaths.length > 0) {
    const listFile = path.join(workDir, 'marker_list.txt')
    await fs.writeFile(listFile, missingMarkerPaths.join('\n'), 'utf8')
    const { stdout } = await runProcess(ocrExe, ['--quiet', '--marker', '0.5', '--list', listFile])
    for (const line of stdout.split(/\r?\n/)) {
      if (!line.startsWith('M\t')) continue
      const rest = line.slice(2)
      const tab = rest.indexOf('\t')
      if (tab <= 0) continue
      const score = Number(rest.slice(0, tab))
      const file = rest.slice(tab + 1)
      if (file && Number.isFinite(score)) markerMap.set(file, score)
    }
  }

  // 本地玩家 ID：显式指定，或 auto 从「行首金框」的那些行推断
  let localId = opts.localId
  if (localId === 'auto') {
    // 只对「有文本的行」采样，和 PS 的 Get-AutoLocalId 一致
    if (markerPaths.length > 0 && markerMap.size === 0) {
      // 旧版 kfocr 把 --marker 当成图片路径，stdout 不会有 M 行；点名让人重建，别只报「样本不足」
      throw new Error('kfocr 没有输出 --marker 结果（需要带 --marker 的新构建：cd kfocr && cargo build --release --offline）')
    }
    const autoId = autoLocalId(rows, p => markerMap.get(p) ?? 0)
    if (!autoId) {
      throw new Error('无法自动判定本地玩家 ID（带标记得的击杀样本不足），请用 --local-id <你的ID> 显式指定')
    }
    localId = autoId
    note(`   自动判定本地 ID: ${localId}`)
  }
  emit('localId', { id: localId })

  // 文本归一化只能证明「本机 ID 在这一行开头」，证明不了它在杀手位；金框可用时再逐行否决一遍。
  const markerOn = markerChannelUsable([...markerMap.values()])
  if (!markerOn) {
    note('   !! 行首金框不可用（ROI 没框住头像框 / kfocr 不支持 --marker），本次退回纯文本判定')
  }
  const candidates = []
  for (const r of rows) {
    const norm = normalizeKillText(r.text, localId)
    if (!norm || norm.length < 3) continue
    candidates.push({
      t: r.t, slot: r.slot, text: norm, score: r.score, raw: r.text, marker: markerMap.get(r.path) ?? 0
    })
  }
  const { kept: hits, dropped } = markerOn
    ? dropUnmarkedHits(candidates)
    : { kept: candidates, dropped: [] }
  for (const d of dropped) {
    note(`   [否决] ${d.t.toFixed(2).padStart(7)}s 行首无金框  ${JSON.stringify(d.raw)} → ${JSON.stringify(d.text)}`)
  }
  note(`   命中本地玩家击杀的行 ${hits.length} 条${dropped.length > 0 ? `（行首无金框否决 ${dropped.length} 条）` : ''}`)

  // ── 3/4 按屏幕占位重建 → 击杀事件 ──────────────────────────────
  note('[3/4] 按屏幕占位重建 -> 击杀事件 ...')
  // 判定逻辑见 scripts/lib/events.mjs：killfeed 是队列，同一条文本可以合法地出现多次
  // （贤者复活、暮蝶自我复活都会让同一个敌人一回合内被杀多次，一回合最多 7 杀）。
  let events = killEvents(hits, { mergeGap: 3.0, maxAppearance: 6.0 })
  events = mergeVariantEvents(events, { maxGap: 1.5, maxDistance: 1 })
  for (const e of events) note(`   ${e.t.toFixed(2).padStart(7)}  slot=${e.slot}  ${e.score.toFixed(3)}  ${e.text}`)
  emit('kills', {
    count: events.length,
    kills: events.map(e => ({ t: e.t, text: e.text, slot: e.slot, score: e.score }))
  })

  // ── 4/4 切片 + 拼接 ──────────────────────────────────────────
  note('[4/4] 切片 + 拼接 ...')
  const segs = highlightSegments(events, { pre: PRE, post: POST, mergeGap: MERGE, maxDuration: MAXSEG })
  if (segs.length === 0) {
    throw new Error(events.length === 0
      ? '未检测到本机玩家击杀，无法生成集锦'
      : `检测到 ${events.length} 次击杀，但都落在开头 ${PRE + 1}s 内（前摇不足），没有可剪辑的片段`)
  }

  const listFile = path.join(workDir, 'list.txt')
  await fs.rm(listFile, { force: true })
  await fs.writeFile(listFile, '', 'utf8')
  const swCut = Date.now()

  // 编码参数：libx264 是默认（与 PS 引擎逐字节一致）；nvenc 快一点但同画质文件更大。
  // 两者都按「参数确定 + 失败回退 libx264」处理，避免某台机器没有 NVENC 时整条流水线挂掉。
  const encoderArgs = {
    libx264: ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-pix_fmt', 'yuv420p'],
    nvenc: ['-c:v', 'h264_nvenc', '-preset', 'p4', '-rc', 'vbr', '-cq', '24', '-b:v', '0', '-pix_fmt', 'yuv420p'],
    qsv: ['-c:v', 'h264_qsv', '-preset', 'veryfast', '-global_quality', '22', '-pix_fmt', 'nv12'],
    amf: ['-c:v', 'h264_amf', '-quality', 'speed', '-rc', 'cqp', '-qp_i', '22', '-qp_p', '22', '-pix_fmt', 'yuv420p']
  }
  const encoderLabel = { libx264: 'libx264', nvenc: 'h264_nvenc（硬编）', qsv: 'h264_qsv（核显硬编）', amf: 'h264_amf（AMD 硬编）' }
  let encoder = opts.encoder
  if (!opts.fastCopy && encoder !== 'libx264') {
    const candidates = encoder === 'auto' ? ['nvenc', 'qsv', 'amf'] : [encoder]
    let picked = 'libx264'
    for (const cand of candidates) {
      try {
        await runProcess(opts.ffmpeg, [
          '-v', 'error', '-f', 'lavfi', '-i', 'color=c=black:s=256x144:d=0.1',
          ...encoderArgs[cand], '-f', 'null', '-'
        ])
        picked = cand
        break
      } catch {}
    }
    if (picked === 'libx264' && encoder !== 'auto') {
      note(`   !! ${encoder} 不可用，回退 libx264`)
    }
    encoder = picked
    note(`   编码器: ${encoderLabel[encoder]}`)
  }

  const clips = [] // { index, path, dur, text }
  for (let n = 0; n < segs.length; n++) {
    const sg = segs[n]
    clips.push({
      index: n + 1,
      dur: psRound(sg.end - sg.start, 2),
      text: sg.text,
      path: path.join(workDir, 'clips', `k${String(n + 1).padStart(2, '0')}.mp4`)
    })
  }
  for (const c of clips) {
    note(`   #${c.index}  ${segs[c.index - 1].start.toFixed(2).padStart(7)}s +${c.dur.toFixed(2).padStart(5)}s  ${c.text}`)
  }

  const renderClip = async (c) => {
    try {
      // --fast-copy：直接从最近关键帧 -c copy，零重编码（段落首尾会有最多一个 GOP 的误差）
      const videoArgs = opts.fastCopy ? ['-c', 'copy'] : (encoderArgs[encoder] ?? encoderArgs.libx264)
      const audioArgs = opts.fastCopy ? [] : ['-c:a', 'aac', '-b:a', '192k']
      await runProcess(opts.ffmpeg, [
        '-y', '-v', 'error',
        '-ss', String(segs[c.index - 1].start), '-i', source, '-t', String(c.dur),
        ...videoArgs, ...audioArgs,
        c.path
      ])
    } catch (err) {
      if (encoder !== 'libx264' && !opts.fastCopy) {
        // 单片硬编失败：退回 libx264 重来，并把本轮后面的段也切回软编
        note(`   !! #${c.index} ${encoder} 失败，改用 libx264（${String(err.message).split('\n')[0]}）`)
        encoder = 'libx264'
        await runProcess(opts.ffmpeg, [
          '-y', '-v', 'error',
          '-ss', String(segs[c.index - 1].start), '-i', source, '-t', String(c.dur),
          ...encoderArgs.libx264, '-c:a', 'aac', '-b:a', '192k',
          c.path
        ])
        return
      }
      throw err
    }
  }

  // 并发切片：每段都是独立 ffmpeg，串行只是历史遗留。并发数受 --cut-jobs 控制，
  // 默认 1 = 既有行为（segments 顺序与成片字节都不变）。
  const cutJobs = Math.max(1, Math.min(opts.cutJobs, clips.length || 1))
  let cutNext = 0
  let cutDone = 0
  const cutWorker = async () => {
    for (;;) {
      const c = clips[cutNext++]
      if (!c) return
      await renderClip(c)
      cutDone++
      const pct = clips.length > 0 ? 70 + 25.0 * cutDone / clips.length : 95
      emit('progress', { pct: psRound(pct, 1), text: `切片 ${cutDone}/${clips.length}` })
    }
  }
  await Promise.all(Array.from({ length: cutJobs }, cutWorker))

  // 拼接顺序必须按段号，不能按完成顺序
  let validClips = 0
  for (const c of clips) {
    if (!(await exists(c.path))) { note(`   !! 切片失败 ${c.path}`); continue }
    const escaped = c.path.replace(/\\/g, '/').replace(/'/g, "'\\''")
    await fs.appendFile(listFile, `file '${escaped}'\n`, 'utf8')
    validClips++
  }
  if (validClips === 0) throw new Error('所有切片都失败，无法拼接成片')

  const reel = path.join(workDir, 'highlight_reel.mp4')
  await runProcess(opts.ffmpeg, ['-y', '-v', 'error', '-f', 'concat', '-safe', '0', '-i', listFile, '-c', 'copy', '-movflags', '+faststart', reel])
  note(`   切片 + 拼接耗时 ${((Date.now() - swCut) / 1000).toFixed(1)}s${opts.fastCopy ? '（-c copy 无损直剪）' : ''}`)

  // ── 侧车元数据：kills.json（成片旁边那份，海报墙/作品库靠它取数）──────
  // 每杀都要有「在成片里的第几秒」和「受害者」，作品库才能画击杀打点、
  // 按单场交战击杀数标 ACE/4K —— 这些都只能在剪辑时算，事后无法从 mp4 反推。
  const segOffset = [] // 每段在成片里的起始偏移（段间不重叠，直接累加）
  let acc = 0
  for (const sg of segs) {
    segOffset.push(acc)
    acc += Math.max(0, sg.end - sg.start)
  }
  const kills = events.map(e => {
    let segIndex = -1
    for (let i = 0; i < segs.length; i++) {
      if (e.t >= segs[i].start - 1e-6 && e.t <= segs[i].end + 1e-6) { segIndex = i; break }
    }
    const inSeg = segIndex >= 0 ? psRound(e.t - segs[segIndex].start, 2) : null
    return {
      t: e.t,
      timeInReel: segIndex >= 0 ? psRound(segOffset[segIndex] + (e.t - segs[segIndex].start), 2) : null,
      victim: localId && e.text.startsWith(localId) ? e.text.slice(localId.length) : e.text,
      text: e.text,
      slot: e.slot,
      score: e.score,
      segment: segIndex >= 0 ? segIndex + 1 : null,
      timeInSegment: inSeg
    }
  })
  const segList = segs.map((sg, i) => ({
    index: i + 1,
    start: psRound(sg.start, 2),
    end: psRound(sg.end, 2),
    duration: psRound(sg.end - sg.start, 2),
    offsetInReel: psRound(segOffset[i], 2),
    kills: kills.filter(k => k.segment === i + 1).length,
    text: sg.text
  }))
  const maxEngagement = segList.reduce((m, s) => Math.max(m, s.kills), 0)
  const tier = maxEngagement >= 5 ? 'ace' : maxEngagement === 4 ? '4k' : maxEngagement === 3 ? '3k' : maxEngagement === 2 ? '2k' : null

  const meta = {
    version: 1,
    generatedAt: new Date().toISOString(),
    source: path.basename(source),
    profile: roiProfile,
    width: media.width,
    height: media.height,
    fps: media.fps,
    scan_fps: opts.scanFps,
    pre: PRE,
    post: POST,
    localId,
    roi: { x: slotX, w: slotW, h: slotH, slots },
    // tier 按「单场交战击杀数」算：一段就是一个交战，ACE 只认一段里 5 杀以上
    tier,
    maxEngagement,
    kills,
    segments: segList
  }
  await fs.writeFile(path.join(workDir, 'kills.json'), JSON.stringify(meta, null, 2), 'utf8')

  if (!(await exists(reel))) throw new Error('拼接失败')

  // ── 交出去的东西：out/<素材名>/ 里一个成片 + 一份侧车数据 + 一张封面 ──
  const { stdout: durOut } = await runProcess(opts.ffprobe, [
    '-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', reel
  ])
  const durSec = psRound(Number.parseFloat(durOut.trim()), 2)
  await ensureDir(outDir)
  const final = path.join(outDir, 'highlight_reel.mp4')
  await fs.copyFile(reel, final)
  const sizeMb = psRound((await fs.stat(final)).size / (1024 * 1024), 1)

  // 侧车文件放成片旁边，让每个素材目录自解释（作品库只读这几样）
  meta.reel = {
    file: 'highlight_reel.mp4',
    duration: durSec,
    sizeMb,
    width: media.width,
    height: media.height,
    fps: media.fps
  }
  await fs.writeFile(path.join(outDir, 'kills.json'), JSON.stringify(meta, null, 2), 'utf8')

  // 封面：取成片里「场景切换最剧烈」的那一帧（开火/击杀通常就是一次大跳变），
  // 失败就退回 45% 处。作品库直接用它，不用每次开墙都跑 ffmpeg。
  const posterFile = path.join(outDir, 'poster.jpg')
  try {
    const posterAt = pickPosterTimeFromKills(kills, segList, durSec)
    await runProcess(opts.ffmpeg, [
      '-y', '-v', 'error', '-ss', String(posterAt), '-i', final,
      '-frames:v', '1', '-vf', 'scale=960:-2', '-q:v', '5', posterFile
    ])
  } catch {
    note('   !! 封面生成失败（不影响成片）')
  }

  emit('segments', {
    count: segs.length,
    segments: segs.map(s => ({ start: psRound(s.start, 2), end: psRound(s.end, 2), text: s.text }))
  })
  emit('result', {
    output: final,
    stem,
    duration: durSec,
    width: media.width,
    height: media.height,
    profile: roiProfile,
    scanFps: opts.scanFps,
    localId,
    kills: events.length,
    segments: segs.length,
    tier,
    maxEngagement,
    sizeMb,
    elapsed: elapsed()
  })

  // 中间产物（抽帧、OCR 结果、切片、kills.json）默认删掉：这些对使用者没有意义
  if (!opts.keepWork) {
    await fs.rm(workDir, { recursive: true, force: true })
    // 顺手清掉空掉的父目录（<temp>/AutoReel），别在临时目录里留壳
    const parent = path.dirname(workDir)
    try {
      const left = await fs.readdir(parent)
      if (left.length === 0) await fs.rmdir(parent)
    } catch {}
  }

  note('')
  note(`成片: ${final}`)
  note(`      ${durSec} s   ${events.length} 次击杀 → ${segs.length} 段   ${sizeMb.toFixed(1)} MB   总耗时 ${elapsed().toFixed(1)}s`)
  if (opts.keepWork) note(`      中间产物: ${workDir}`)
}

main()
  .catch(err => {
    process.stderr.write(`[highlight.mjs] ${err?.message ?? err}\n`)
    process.exitCode = 1
  })
  .finally(() => cleanupCapture())

