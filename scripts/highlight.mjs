#!/usr/bin/env node
/**
 * scripts/highlight.mjs —— AutoReel 唯一的引擎（0.3.0 起 PowerShell 版已删除，见 CHANGELOG.md）。
 *
 * 一步从 NVIDIA 即时回放剪出击杀集锦：抽帧 → OCR → 重建击杀事件 → 切片 → 拼接。
 *
 * 输出只保留成片：默认写到 out/<素材名>/highlight_reel.mp4，并在旁边留两份侧车文件——
 * kills.json（每杀的时间/受害者/段号、tier、本机 ID）与 poster.jpg（封面，取自最高连杀段的击杀瞬间）。
 * 作品库/海报墙只读这两份，不必重新分析成片。
 * 中间产物（抽帧、OCR 结果、切片）默认放在系统临时目录，跑完自动删除；
 * 需要复用或排查时加 --keep-work，并把 --work 指到一个想保留的目录。
 *
 * 判定逻辑全部在 scripts/lib/events.mjs（纯函数，可在 scripts/test-events.mjs 里合成用例覆盖）；
 * 外部进程只有 ffmpeg / ffprobe / kfocr，调用的参数集中在本文件里，便于逐条核对。
 *
 * 用法：
 *   node scripts/highlight.mjs --source "<...>.DVR.mp4" --release
 *   node scripts/highlight.mjs --source ... --local-id 乐邦詹士 --release --machine
 *
 * 参数：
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
 *   --release              用 release 版 kfocr
 *   --chunk-size <n>       批处理每多少次调用一个进程，默认 60
 *   --keep-work            跑完不删中间产物
 *   --machine              stdout 只输出 `HC <json>` 事件行，人读信息走 stderr
 *   --roi "x,w,h,y1,y2,y3" 击杀条 ROI override（源视频像素），默认 auto
 *
 * 速度相关（详见 docs/BENCHMARKS.md 的实测结论，都是可关的开关，默认保持既有行为）：
 *   --extract <full|keyframe|hybrid>  抽帧策略。full=整片解码后按 fps 取样（默认，帧级精确）；
 *                              keyframe=GOP 允许时只解关键帧（快 7×，但取样帧可能相差
 *                              最多一个取样间隔，成片时间戳同样有这点偏差）；
 *                              hybrid=先关键帧硬解粗扫定位活跃窗口，再只对活跃窗口软解精扫
 *                              （兼得近 keyframe 速度与 full 级时间精度，GOP 不符时自动回退 full）
 *   --upscale <0|2|3|4>        传给 kfocr 的上采样倍率（先切后识默认 2，--no-crop 默认 3）
 *   --hwaccel <off|auto|cuda|d3d11va> 硬解。默认 auto：只在 --extract keyframe 下探测
 *                              （那里硬解有 7× 收益）；full 模式即使 auto 也退回软解
 *                              （整片硬解更慢，且像素与软解不完全一致）
 *   --encoder <libx264|nvenc|auto> 切片编码器，默认 libx264（历史成片就是这一档，可逐字节复现）；
 *                              nvenc 快约 1.4×，但同画质文件大约 1.8×
 *   --fast-copy                切片走 -c copy 无损直剪（快到 0.2s，段落首尾对齐到关键帧，
 *                              间隔 0.5s 的素材误差 ≤0.5s）
 *   --cut-jobs <n>             切片并发数，默认 1（实测 4 路只快 0.2s：x264 已经吃满核心）
 *   --no-prefilter             kfocr 前置空槽过滤（A/B 用，关掉会慢很多）
 *   --no-dedup                 kfocr 帧间去重（A/B 用）
 *   --no-crop                  关掉击杀条先切后识预处理（A/B 用，见 docs/KFOCR-CROP.md）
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
  matchSelfKillRow,
  mergeVariantEvents
} from './lib/events.mjs'
import { captureDir, cleanupCapture, runProcess } from './lib/proc.mjs'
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
    release: false,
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
    dedup: true,
    crop: true,
    upscale: undefined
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
    '--ocr-jobs': 'ocrJobs',
    '--upscale': 'upscale'
  }
  const flags = {
    '--reuse': 'reuse',
    '--release': 'release',
    '--keep-work': 'keepWork',
    '--machine': 'machine',
    '--fast-copy': 'fastCopy'
  }
  const numbers = new Set(['--scan-fps', '--chunk-size', '--pre', '--post', '--cut-jobs', '--ocr-jobs'])
  const offFlags = { '--no-prefilter': 'prefilter', '--no-dedup': 'dedup', '--no-crop': 'crop' }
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
  if (!['full', 'keyframe', 'hybrid'].includes(opts.extract)) throw new Error(`--extract 需要 full / keyframe / hybrid（收到 ${opts.extract}）`)
  if (opts.upscale !== undefined && !['0', '2', '3', '4'].includes(String(opts.upscale))) {
    throw new Error(`--upscale 需要 0、2、3 或 4（收到 ${opts.upscale}）`)
  }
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

async function cleanupStaleTempDirs (keepWorkDir) {
  const cutoff = Date.now() - 24 * 3600 * 1000
  const tmpRoot = os.tmpdir()
  const norm = (p) => process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p)
  const ownCapture = norm(captureDir)
  const ownWork = norm(keepWorkDir)
  try {
    for (const entry of await fs.readdir(tmpRoot, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.isSymbolicLink() || !/^hc-capture-/.test(entry.name)) continue
      const full = path.join(tmpRoot, entry.name)
      if (norm(full) === ownCapture) continue
      const st = await fs.lstat(full).catch(() => null)
      if (st && st.isDirectory() && !st.isSymbolicLink() && st.mtimeMs < cutoff) {
        await fs.rm(full, { recursive: true, force: true }).catch(() => {})
      }
    }
  } catch {}
  const workRoot = path.join(tmpRoot, 'AutoReel')
  try {
    for (const entry of await fs.readdir(workRoot, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue
      const full = path.join(workRoot, entry.name)
      if (norm(full) === ownWork) continue
      const st = await fs.lstat(full).catch(() => null)
      if (st && st.isDirectory() && !st.isSymbolicLink() && st.mtimeMs < cutoff) {
        await fs.rm(full, { recursive: true, force: true }).catch(() => {})
      }
    }
  } catch {}
}

// ── 击杀条 ROI：按源视频规格自适应（见 lib/roi.mjs）────────────────
async function probeMedia (file) {
  const { stdout } = await runProcess(opts.ffprobe, [
    '-v', 'error', '-select_streams', 'v:0',
    '-show_entries', 'stream=width,height,avg_frame_rate',
    '-show_entries', 'format=duration',
    '-of', 'default=nw=1', file
  ])
  let width = 0
  let height = 0
  let fps = 60
  let duration = 0
  for (const line of stdout.split(/\r?\n/)) {
    let m
    if ((m = /^width=(\d+)/.exec(line))) width = Number(m[1])
    else if ((m = /^height=(\d+)/.exec(line))) height = Number(m[1])
    else if ((m = /^avg_frame_rate=(\d+)\/(\d+)/.exec(line)) && Number(m[2]) > 0) fps = Math.trunc(Number(m[1]) / Number(m[2]))
    else if ((m = /^duration=([0-9.]+)/.exec(line))) duration = Number(m[1])
  }
  if (width <= 0 || height <= 0) throw new Error(`无法读取视频分辨率（ffprobe 失败）: ${file}`)
  return { width, height, fps, duration: Number.isFinite(duration) && duration > 0 ? duration : 0 }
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
  // 异步容错清扫超过 24 小时的遗留临时目录，防止被强杀后长期堆积
  cleanupStaleTempDirs(workDir).catch(() => {})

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

  // ── 1/4 + 2/4 抽帧 & OCR（支持 full / keyframe / hybrid）───────
  emit('stage', { name: 'extract', pct: 0, text: `抽帧 fps=${opts.scanFps}` })

  const reuse = opts.reuse && (await exists(path.join(workDir, 'slots')))
  const rowsFile = path.join(workDir, 'rows.json')
  const reuseRows = opts.reuse && (await exists(rowsFile))
  if (reuse) {
    note(`[0/4] --reuse：沿用 ${workDir} 下已有的抽帧与 OCR 结果`)
  } else if (!reuseRows) {
    await fs.rm(workDir, { recursive: true, force: true })
  }
  // clips 每次都要重建：--reuse 只复用抽帧与 OCR，切片必须重新生成，否则上一轮的旧片段会残留
  await fs.rm(path.join(workDir, 'clips'), { recursive: true, force: true })
  await ensureDir(path.join(workDir, 'slots'))
  await ensureDir(path.join(workDir, 'clips'))

  // 单次解码 + split=N 滤镜图（full / hybrid 精扫共用）
  const branches = slots.map((_, i) => `[b${i}]`)
  const cropLines = slots.map((y, s) => `${branches[s]}crop=${slotW}:${slotH}:${slotX}:${y}[s${s}]`)
  const fgFile = path.join(workDir, 'fg.txt')
  const fgHwFile = path.join(workDir, 'fg_hw.txt')
  await fs.writeFile(fgFile, [`fps=${opts.scanFps},split=${slots.length}${branches.join('')}`, ...cropLines].join(';'), 'ascii')
  await fs.writeFile(fgHwFile, [`fps=${opts.scanFps},hwdownload,format=nv12,split=${slots.length}${branches.join('')}`, ...cropLines].join(';'), 'ascii')

  const makeSlotDirs = (baseDir) => slots.map((_, s) => path.join(baseDir, String(s)))
  const resetDirs = async (dirs) => {
    for (const d of dirs) {
      await fs.rm(d, { recursive: true, force: true })
      await ensureDir(d)
    }
  }
  const countPngs = async (dirs) => {
    let n = 0
    for (const d of dirs) {
      try { n += (await fs.readdir(d)).filter(x => x.toLowerCase().endsWith('.png')).length } catch {}
    }
    return n
  }
  const collectSlotFrames = async (baseDir, offsetSec = 0) => {
    const meta = new Map()
    const paths = []
    for (let s = 0; s < slots.length; s++) {
      const dir = path.join(baseDir, String(s))
      const names = (await fs.readdir(dir).catch(() => [])).filter(n => n.toLowerCase().endsWith('.png')).sort()
      for (const name of names) {
        const full = path.join(dir, name)
        const frameIdx = Number.parseInt(path.basename(name, '.png'), 10) - 1
        meta.set(full, { slot: s, t: psRound(offsetSec + frameIdx / opts.scanFps, 2) })
        paths.push(full)
      }
    }
    return { paths, frameMeta: meta }
  }
  const buildMapArgs = (slotDirs) => {
    const args = []
    for (let s = 0; s < slots.length; s++) {
      args.push('-map', `[s${s}]`, '-compression_level', '0', path.join(slotDirs[s], '%04d.png'))
    }
    return args
  }

  // M 行格式：M<TAB>分值<TAB>路径（路径允许含 TAB，所以只切前两段）
  const markerMap = new Map()
  const parseMarkerLine = (line) => {
    if (!line.startsWith('M\t')) return false
    const rest = line.slice(2)
    const tab = rest.indexOf('\t')
    if (tab > 0) {
      const score = Number(rest.slice(0, tab))
      const file = rest.slice(tab + 1)
      if (file && Number.isFinite(score)) markerMap.set(file, score)
    }
    return true
  }

  const runOcrOnPaths = async (paths, frameMeta, { tag = 'full', pctStart = 10, pctSpan = 55 } = {}) => {
    const rowsOut = []
    const lastRowByFile = new Map()
    const addRow = (file, tsvLine) => {
      const p = tsvLine.split('\t')
      if (p.length < 7) return
      const m = frameMeta.get(file)
      if (!m) return
      const row = { t: psRound(m.t, 2), slot: m.slot, text: p[6], score: Number(p[5]), path: file }
      rowsOut.push(row)
      lastRowByFile.set(file, row)
    }

    // kfocr 前置过滤/去重/先切后识默认开启；带上 --with-marker 0.5 同趟输出 M 行，免去二次解码。
    const ocrFlags = ['--quiet', '--models', modelsDir, '--with-marker', '0.5']
    if (!opts.prefilter) ocrFlags.push('--no-prefilter')
    if (!opts.dedup) ocrFlags.push('--no-dedup')
    if (!opts.crop) ocrFlags.push('--no-crop')
    else ocrFlags.push('--structured')
    if (opts.upscale !== undefined) ocrFlags.push('--upscale', String(opts.upscale))
    const filterStats = { ran: 0, skipped: 0, empty: 0, dup: 0 }
    const cropStats = { hit: 0, fallback: 0, noSplit: 0, narrow: 0, err: 0 }

    const chunkCount = Math.ceil(paths.length / opts.chunkSize)
    if (chunkCount === 0) return { rows: rowsOut, filterStats, cropStats }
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
        const listFile = path.join(workDir, `ocr_list_${tag}_${c}.txt`)
        await fs.writeFile(listFile, chunkPaths.join('\n'), 'utf8')
        const { stdout, stderr } = await runProcess(ocrExe, [...ocrFlags, '--list', listFile])
        let cur = null
        for (const line of stdout.split(/\r?\n/)) {
          if (!line) continue
          if (line.startsWith('F\t')) { cur = line.slice(2); continue }
          if (parseMarkerLine(line)) continue
          if (!cur) {
            if (chunkPaths.length !== 1) continue
            cur = chunkPaths[0]
          }
          if (line.startsWith('S\t')) {
            const target = lastRowByFile.get(cur)
            if (target) {
              const sp = line.split('\t')
              if (sp.length >= 5) {
                target.team = sp[1]
                target.yellowBar = sp[2] === '1'
                target.killer = sp[3]
                target.victim = sp[4]
              }
            }
            continue
          }
          addRow(cur, line)
        }
        for (const m of stderr.matchAll(/^\[filter\] 推理 (\d+) 张  跳过 (\d+) 张（空槽 (\d+) \/ 帧间重复 (\d+)）/gm)) {
          filterStats.ran += Number(m[1])
          filterStats.skipped += Number(m[2])
          filterStats.empty += Number(m[3])
          filterStats.dup += Number(m[4])
        }
        for (const m of stderr.matchAll(/^\[crop\] 命中 (\d+) 回退 (\d+)（无跳变 (\d+) \/ 窗口过窄 (\d+) \/ 异常 (\d+)）/gm)) {
          cropStats.hit += Number(m[1])
          cropStats.fallback += Number(m[2])
          cropStats.noSplit += Number(m[3])
          cropStats.narrow += Number(m[4])
          cropStats.err += Number(m[5])
        }
        finished++
        const done = Math.min(finished * opts.chunkSize, paths.length)
        const pct = pctStart + pctSpan * done / Math.max(1, paths.length)
        emit('progress', { pct: psRound(pct, 1), text: `OCR ${done}/${paths.length}` })
      }
    }
    await Promise.all(Array.from({ length: jobs }, worker))
    rowsOut.sort((a, b) => (a.slot - b.slot) || (a.t - b.t))
    for (const r of rowsOut) {
      if (markerMap.has(r.path)) r.marker = markerMap.get(r.path)
    }
    return { rows: rowsOut, filterStats, cropStats }
  }

  const runFullExtract = async (mode, baseSlotDir, { skipGopProbe = false } = {}) => {
    const slotDirs = makeSlotDirs(baseSlotDir)
    let extractMode = mode
    let hw = opts.hwaccel
    if (extractMode === 'keyframe' && !skipGopProbe) {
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
    if (hw === 'auto') {
      hw = 'off'
      if (extractMode === 'keyframe') {
        for (const kind of ['cuda', 'd3d11va']) {
          if (await probeHwaccel(kind, source, opts.scanFps)) { hw = kind; break }
        }
      }
    }
    const attempts = []
    if (extractMode === 'keyframe') {
      if (hw !== 'off') attempts.push({ mode: 'keyframe', hw })
      attempts.push({ mode: 'keyframe', hw: 'off' })
      attempts.push({ mode: 'full', hw: 'off' })
    } else {
      if (hw !== 'off') attempts.push({ mode: 'full', hw })
      attempts.push({ mode: 'full', hw: 'off' })
    }
    const mapArgs = buildMapArgs(slotDirs)
    const t0 = Date.now()
    let usedAttempt = null
    for (const attempt of attempts) {
      await resetDirs(slotDirs)
      try {
        const useHw = attempt.hw !== 'off'
        const hwArgs = useHw ? ['-hwaccel', attempt.hw, '-hwaccel_output_format', hwOutputFmt(attempt.hw)] : []
        const skipArgs = attempt.mode === 'keyframe' ? ['-skip_frame', 'nokey'] : []
        await runProcess(opts.ffmpeg, [
          '-y', '-v', 'error', ...hwArgs, ...skipArgs, '-i', source,
          '-/filter_complex', useHw ? fgHwFile : fgFile, ...mapArgs
        ])
        if ((await countPngs(slotDirs)) > 0) { usedAttempt = attempt; break }
        note(`   !! ${attempt.mode}${attempt.hw !== 'off' ? `+${attempt.hw}` : ''} 没有产出帧，换下一种配置`)
      } catch (err) {
        note(`   !! ${attempt.mode}${attempt.hw !== 'off' ? `+${attempt.hw}` : ''} 失败（${String(err.message).split('\n')[0]}），换下一种配置`)
      }
    }
    if (!usedAttempt) throw new Error('抽帧失败：所有解码配置都没产出帧')
    const extractSeconds = (Date.now() - t0) / 1000
    const frames = await countPngs(slotDirs)
    return { extractSeconds, frames, usedAttempt }
  }

  const logOcrStats = (scanned, rowCount, ocrSeconds, filterStats, cropStats) => {
    note(`   识别 ${scanned} 张，得到 ${rowCount} 行文本，OCR 耗时 ${ocrSeconds.toFixed(1)}s（${Math.round((ocrSeconds * 1000) / Math.max(1, scanned))}ms/张，按全量帧数折算）`)
    if (filterStats.skipped > 0) {
      note(`   前置过滤：推理 ${filterStats.ran} 张，跳过 ${filterStats.skipped} 张`
        + `（空槽 ${filterStats.empty} / 帧间重复 ${filterStats.dup}）`)
    }
    if (opts.crop && (cropStats.hit > 0 || cropStats.fallback > 0)) {
      note(`   先切后识：命中 ${cropStats.hit}，回退 ${cropStats.fallback}`
        + `（无跳变 ${cropStats.noSplit} / 窗口过窄 ${cropStats.narrow} / 异常 ${cropStats.err}）`)
    }
  }

  let rows
  if (reuseRows) {
    note('[2/4] OCR ...')
    const parsed = JSON.parse((await fs.readFile(rowsFile, 'utf8')).replace(/^\uFEFF/, ''))
    rows = Array.isArray(parsed) ? parsed : [parsed]
    for (const r of rows) {
      if (r.path && Number.isFinite(r.marker)) markerMap.set(r.path, r.marker)
    }
    note(`   复用 rows.json，识别到 ${rows.length} 行`)
    emit('progress', { pct: 65, text: `复用 OCR 结果 ${rows.length} 行` })
  } else if (opts.extract === 'hybrid') {
    note(`[1/4] hybrid 抽帧（粗扫 keyframe → 精扫活跃窗口，fps=${opts.scanFps}）...`)
    const { gop, keys } = await probeGop(source)
    const maxGop = 1.25 / opts.scanFps
    let didHybrid = false
    if (!Number.isFinite(gop) || gop > maxGop) {
      note(`   !! --extract hybrid 不适用：GOP≈${Number.isFinite(gop) ? gop.toFixed(2) : '未知'}s`
        + ` > 取样间隔 ${(1 / opts.scanFps).toFixed(2)}s（采样点 ${keys} 个），回退整片解码`)
    } else {
      note(`   keyframe 粗扫：GOP≈${gop.toFixed(2)}s（采样点 ${keys} 个），只解关键帧`)
      const coarseBase = path.join(workDir, 'coarse_slots')
      const coarseExt = await runFullExtract('keyframe', coarseBase, { skipGopProbe: true })
      note(`   粗扫抽帧耗时 ${coarseExt.extractSeconds.toFixed(2)}s（${coarseExt.frames} 张，模式 ${coarseExt.usedAttempt.mode}${coarseExt.usedAttempt.hw !== 'off' ? ` + 硬解 ${coarseExt.usedAttempt.hw}` : ''}）`)
      emit('progress', { pct: 12, text: `粗扫抽帧完成 ${coarseExt.extractSeconds.toFixed(1)}s` })

      note('[2/4] OCR（hybrid）...')
      note(`   引擎: ${ocrExe}`)
      note(`   模型: ${modelsDir}`)
      const swCoarse = Date.now()
      const { paths: coarsePaths, frameMeta: coarseMeta } = await collectSlotFrames(coarseBase, 0)
      const coarseOcr = await runOcrOnPaths(coarsePaths, coarseMeta, { tag: 'coarse', pctStart: 12, pctSpan: 18 })
      const coarseSec = (Date.now() - swCoarse) / 1000
      logOcrStats(coarsePaths.length, coarseOcr.rows.length, coarseSec, coarseOcr.filterStats, coarseOcr.cropStats)

      // 非对称前扩 [-5s, +2s]：击杀条停留 4–5s，避免粗扫命中在淡出端时漏掉首次出现时刻
      const rawWindows = coarseOcr.rows
        .filter(r => r.team !== 'enemy')
        .map(r => {
          const s = Math.max(0, Math.floor(r.t - 5))
          const e = media.duration > 0 ? Math.min(Math.ceil(media.duration), Math.ceil(r.t + 2)) : Math.ceil(r.t + 2)
          return [s, Math.max(s + 1, e)]
        })
        .sort((a, b) => a[0] - b[0])
      const windows = []
      for (const [s, e] of rawWindows) {
        const last = windows[windows.length - 1]
        if (last && s <= last[1] + 2) last[1] = Math.max(last[1], e)
        else windows.push([s, e])
      }
      const covered = windows.reduce((sum, [s, e]) => sum + (e - s), 0)

      if (windows.length === 0) {
        throw new Error('未检测到本机玩家击杀，无法生成集锦')
      } else if (media.duration > 0 && covered / media.duration >= 0.75) {
        note(`   !! hybrid 活跃窗口占全片 ${Math.round(100 * covered / media.duration)}%（≥75%），改走单趟 full`)
        markerMap.clear()
      } else if (media.duration <= 0 && windows.length > 8) {
        note(`   !! hybrid 无法读取视频时长且活跃窗口过多（${windows.length} 个），改走单趟 full`)
        markerMap.clear()
      } else {
        try {
          const swFine = Date.now()
          const finePaths = []
          const fineMeta = new Map()
          for (let i = 0; i < windows.length; i++) {
            const [wStart, wEnd] = windows[i]
            const fineBase = path.join(workDir, `fine_${i}`, 'slots')
            const fineDirs = makeSlotDirs(fineBase)
            await resetDirs(fineDirs)
            await runProcess(opts.ffmpeg, [
              '-y', '-v', 'error', '-ss', String(wStart), '-i', source, '-t', String(wEnd - wStart),
              '-/filter_complex', fgFile, ...buildMapArgs(fineDirs)
            ])
            const got = await collectSlotFrames(fineBase, wStart)
            for (const p of got.paths) {
              finePaths.push(p)
              fineMeta.set(p, got.frameMeta.get(p))
            }
          }
          if (finePaths.length === 0) throw new Error('精扫未产出任何帧')
          const fineExtSec = (Date.now() - swFine) / 1000
          note(`   精扫窗口 ${windows.length} 个（覆盖 ${covered}s${media.duration > 0 ? ` / ${media.duration.toFixed(0)}s` : ''}），抽帧耗时 ${fineExtSec.toFixed(2)}s（${finePaths.length} 张）`)
          emit('progress', { pct: 35, text: `精扫抽帧 ${finePaths.length} 张` })

          markerMap.clear()
          const swFineOcr = Date.now()
          const fineOcr = await runOcrOnPaths(finePaths, fineMeta, { tag: 'fine', pctStart: 35, pctSpan: 30 })
          const fineOcrSec = (Date.now() - swFineOcr) / 1000
          logOcrStats(finePaths.length, fineOcr.rows.length, fineOcrSec, fineOcr.filterStats, fineOcr.cropStats)
          rows = fineOcr.rows
          didHybrid = true
        } catch (err) {
          note(`   !! hybrid 精扫失败（${String(err?.message ?? err).split('\n')[0]}），回退单趟 full`)
          markerMap.clear()
        }
      }
    }
    if (!didHybrid) {
      const ext = await runFullExtract('full', path.join(workDir, 'slots'))
      note(`   抽帧耗时 ${ext.extractSeconds.toFixed(2)}s（${ext.frames} 张，模式 ${ext.usedAttempt.mode}）`)
      emit('progress', { pct: 10, text: `抽帧完成 ${ext.extractSeconds.toFixed(1)}s` })
      note('[2/4] OCR ...')
      note(`   引擎: ${ocrExe}`)
      note(`   模型: ${modelsDir}`)
      const swOcr = Date.now()
      const { paths, frameMeta } = await collectSlotFrames(path.join(workDir, 'slots'), 0)
      const res = await runOcrOnPaths(paths, frameMeta, { tag: 'full', pctStart: 10, pctSpan: 55 })
      logOcrStats(paths.length, res.rows.length, (Date.now() - swOcr) / 1000, res.filterStats, res.cropStats)
      rows = res.rows
    }
    await fs.writeFile(rowsFile, JSON.stringify(rows, null, 2), 'utf8')
    emit('progress', { pct: 65, text: `OCR 完成 ${rows.length} 行` })
  } else {
    note(`[1/4] 抽帧 fps=${opts.scanFps}（单次解码 + split=${slots.length}，文档 §8.2）...`)
    if (opts.reuse && (await exists(path.join(workDir, 'slots', '0', '0001.png')))) {
      note('   复用已有抽帧')
      emit('progress', { pct: 10, text: '复用已有抽帧' })
    } else {
      const ext = await runFullExtract(opts.extract, path.join(workDir, 'slots'))
      note(`   抽帧耗时 ${ext.extractSeconds.toFixed(2)}s（${ext.frames} 张，模式 ${ext.usedAttempt.mode}${ext.usedAttempt.hw !== 'off' ? ` + 硬解 ${ext.usedAttempt.hw}` : ''}）`)
      emit('progress', { pct: 10, text: `抽帧完成 ${ext.extractSeconds.toFixed(1)}s` })
    }

    note('[2/4] OCR ...')
    note(`   引擎: ${ocrExe}`)
    note(`   模型: ${modelsDir}`)
    const swOcr = Date.now()
    const { paths, frameMeta } = await collectSlotFrames(path.join(workDir, 'slots'), 0)
    const res = await runOcrOnPaths(paths, frameMeta, { tag: 'full', pctStart: 10, pctSpan: 55 })
    rows = res.rows
    await fs.writeFile(rowsFile, JSON.stringify(rows, null, 2), 'utf8')
    const ocrSeconds = (Date.now() - swOcr) / 1000
    logOcrStats(paths.length, rows.length, ocrSeconds, res.filterStats, res.cropStats)
    emit('progress', { pct: 65, text: `OCR 完成 ${paths.length} 张 / ${rows.length} 行，${ocrSeconds.toFixed(1)}s` })
  }

  // ── 行首金框：既用来推断本机 ID，也用来逐行否决（BUGS #1 / TODO #1）─────────
  emit('stage', { name: 'detect', pct: 65, text: '重建击杀事件' })
  const markerPaths = [...new Set(rows.filter(r => r.text && r.path).map(r => r.path))]
  const missingMarkerPaths = markerPaths.filter(p => !markerMap.has(p))
  if (missingMarkerPaths.length > 0) {
    const listFile = path.join(workDir, 'marker_list.txt')
    await fs.writeFile(listFile, missingMarkerPaths.join('\n'), 'utf8')
    const { stdout } = await runProcess(ocrExe, ['--quiet', '--marker', '0.5', '--list', listFile])
    for (const line of stdout.split(/\r?\n/)) parseMarkerLine(line)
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

  // 文本归一化只能证明「本机 ID 在这一行开头」，证明不了它在杀手位；金框/结构化阵营可用时再逐行否决一遍。
  const hasYellowBorder = rows.some(r => r.yellowBar === true)
  const markerOn = hasYellowBorder || markerChannelUsable([...markerMap.values()])
  if (!markerOn) {
    note('   !! 行首金框不可用（ROI 没框住头像框 / kfocr 不支持 --marker），本次退回纯文本判定')
  }
  const candidates = []
  for (const r of rows) {
    const matched = matchSelfKillRow(r, localId)
    if (!matched || matched.text.length < 3) continue
    candidates.push({
      t: r.t,
      slot: r.slot,
      text: matched.text,
      killer: matched.killer,
      victim: matched.victim,
      team: matched.team,
      yellowBar: matched.yellowBar,
      score: r.score,
      raw: r.text,
      marker: markerMap.get(r.path) ?? 0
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

  // 编码参数：libx264 是默认档（成片与历史一致）；nvenc 快一点但同画质文件更大。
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

  await ensureDir(outDir)
  const final = path.join(outDir, 'highlight_reel.mp4')
  const killsFile = path.join(outDir, 'kills.json')
  const posterFile = path.join(outDir, 'poster.jpg')
  const tmpReel = path.join(outDir, `.highlight_reel.${process.pid}.tmp.mp4`)
  const tmpKills = path.join(outDir, `.kills.${process.pid}.json.tmp`)
  const tmpPoster = path.join(outDir, `.poster.${process.pid}.tmp.jpg`)

  let durSec = 0
  let sizeMb = 0
  let tier = null
  let maxEngagement = 0
  try {
    await runProcess(opts.ffmpeg, ['-y', '-v', 'error', '-f', 'concat', '-safe', '0', '-i', listFile, '-c', 'copy', '-movflags', '+faststart', tmpReel])
    if (!(await exists(tmpReel))) throw new Error('拼接失败')
    note(`   切片 + 拼接耗时 ${((Date.now() - swCut) / 1000).toFixed(1)}s${opts.fastCopy ? '（-c copy 无损直剪）' : ''}`)

    // ── 侧车元数据：全部在 tmpReel 上准备完毕后再集中 rename，避免跨文件错配 ──
    const segOffset = [] // 每段在成片里的起始偏移（段间不重叠，直接累加）
    let acc = 0
    for (const sg of segs) {
      segOffset.push(acc)
      acc += Math.max(0, sg.end - sg.start)
    }
    const victimByEvent = new Map()
    for (const h of hits) {
      if (h.victim && !victimByEvent.has(h.text)) victimByEvent.set(h.text, h.victim)
    }
    const kills = events.map(e => {
      let segIndex = -1
      for (let i = 0; i < segs.length; i++) {
        if (e.t >= segs[i].start - 1e-6 && e.t <= segs[i].end + 1e-6) { segIndex = i; break }
      }
      const inSeg = segIndex >= 0 ? psRound(e.t - segs[segIndex].start, 2) : null
      const victim = victimByEvent.get(e.text) ?? (localId && e.text.startsWith(localId) ? e.text.slice(localId.length) : e.text)
      return {
        t: e.t,
        timeInReel: segIndex >= 0 ? psRound(segOffset[segIndex] + (e.t - segs[segIndex].start), 2) : null,
        killer: localId,
        victim,
        team: 'ally',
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
    maxEngagement = segList.reduce((m, s) => Math.max(m, s.kills), 0)
    tier = maxEngagement >= 5 ? 'ace' : maxEngagement === 4 ? '4k' : maxEngagement === 3 ? '3k' : maxEngagement === 2 ? '2k' : null

    const { stdout: durOut } = await runProcess(opts.ffprobe, [
      '-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', tmpReel
    ])
    durSec = psRound(Number.parseFloat(durOut.trim()), 2)
    sizeMb = psRound((await fs.stat(tmpReel)).size / (1024 * 1024), 1)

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
      tier,
      maxEngagement,
      kills,
      segments: segList,
      reel: {
        file: 'highlight_reel.mp4',
        duration: durSec,
        sizeMb,
        width: media.width,
        height: media.height,
        fps: media.fps
      }
    }
    const metaJson = JSON.stringify(meta, null, 2)
    await fs.writeFile(tmpKills, metaJson, 'utf8')
    if (opts.keepWork) {
      await fs.writeFile(path.join(workDir, 'kills.json'), metaJson, 'utf8')
    }

    let posterReady = false
    try {
      const posterAt = pickPosterTimeFromKills(kills, segList, durSec)
      await runProcess(opts.ffmpeg, [
        '-y', '-v', 'error', '-ss', String(posterAt), '-i', tmpReel,
        '-frames:v', '1', '-vf', 'scale=960:-2', '-q:v', '5', tmpPoster
      ])
      posterReady = await exists(tmpPoster)
    } catch {
      await fs.rm(tmpPoster, { force: true }).catch(() => {})
      note('   !! 封面生成失败（不影响成片）')
    }

    // 全部产物就绪后集中提交
    await fs.rename(tmpReel, final)
    await fs.rename(tmpKills, killsFile)
    if (posterReady) {
      await fs.rename(tmpPoster, posterFile).catch(() => {})
    }
  } catch (err) {
    await fs.rm(tmpReel, { force: true }).catch(() => {})
    await fs.rm(tmpKills, { force: true }).catch(() => {})
    await fs.rm(tmpPoster, { force: true }).catch(() => {})
    throw err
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


