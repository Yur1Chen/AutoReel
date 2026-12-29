/**
 * 作品库（海报墙）的数据层。
 *
 * 每个 `out/<素材名>/` 目录里放三样东西，这里把它们读成前端能直接吃的形状：
 *   highlight_reel.mp4   成片（也允许 `highlight_reel_ACE.mp4` 之类的变体）
 *   kills.json           引擎写的侧车：每杀的时间/受害者/段号、tier、本机 ID
 *   poster.jpg           封面（引擎写；历史成片这里按需补）
 *
 * 设计原则：
 *   - 只读，不修改成片；唯一会写的是缺封面时补一张 `poster.jpg`。
 *   - 尽量不跑 ffprobe：侧车里有 duration/分辨率就直接用，没有才探测（结果按
 *     (路径, 大小, mtime) 缓存，重启后仍要重探一次，但一次进程内只探一次）。
 *   - 侧车只描述 `highlight_reel.mp4` 那一版；手工剪的变体（ACE 版、修正版…）
 *     只给时长/体积/封面，杀数留空，不猜。
 */
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { readdir, readFile, open, rename, rm, stat } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

export const REEL_NAME = 'highlight_reel.mp4'
const SIDECAR = 'kills.json'
const POSTER = 'poster.jpg'
const VIDEO_EXT = new Set(['.mp4', '.m4v'])

/** tier → 徽章文案（与引擎 kills.json 的 tier 值对应）。 */
export const TIER_LABEL = { ace: 'ACE · 5K+', '4k': '4K', '3k': '3K', '2k': '2K' }

const MAX_PROBE_CACHE = 500
const probeCache = new Map()
const posterInFlight = new Map()

function cacheGet (key) {
  if (!probeCache.has(key)) return undefined
  const value = probeCache.get(key)
  // 刷新 LRU 顺序
  probeCache.delete(key)
  probeCache.set(key, value)
  return value
}

function cacheSet (key, value) {
  if (probeCache.has(key)) probeCache.delete(key)
  probeCache.set(key, value)
  while (probeCache.size > MAX_PROBE_CACHE) {
    const oldest = probeCache.keys().next().value
    if (oldest === undefined) break
    probeCache.delete(oldest)
  }
}

/**
 * 跑一个外部命令并拿 stdout。
 *
 * 刻意把 stdout 重定向到普通文件而不是用管道：DSH 的受限沙箱禁止子进程开命名管道
 * （Node 的默认 pipe 模式会直接 EPERM），插件在沙箱内外都要能用。
 */
function run (cmd, args, timeout = 15000) {
  const outFile = path.join(os.tmpdir(), `autoreel-probe-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.out`)
  return (async () => {
    const outHandle = await open(outFile, 'w')
    let child
    try {
      // stderr 丢弃（ffprobe/ffmpeg 的告警对我们没用）
      child = spawn(cmd, args, { windowsHide: true, stdio: ['ignore', outHandle.fd, 'ignore'] })
      // 必须先挂 error 监听、再关 fd：spawn 失败（PATH 里没有 ffprobe）会在下一个 tick
      // 抛 'error'，等到 close(fd) 之后才挂就已经是 uncaughtException，能带走整个 Host 进程。
      const code = await new Promise((resolve) => {
        const timer = setTimeout(() => {
          try { child.kill() } catch {}
          resolve(-1)
        }, timeout)
        child.on('error', () => { clearTimeout(timer); resolve(-1) })
        child.on('close', (c) => { clearTimeout(timer); resolve(c ?? -1) })
      })
      if (code !== 0) throw new Error(`${path.basename(cmd)} 退出码 ${code}`)
      return await readFile(outFile, 'utf8').catch(() => '')
    } finally {
      await outHandle.close().catch(() => {})
      await rm(outFile, { force: true }).catch(() => {})
    }
  })()
}

async function readJson (file) {
  try {
    return JSON.parse((await readFile(file, 'utf8')).replace(/^\uFEFF/, ''))
  } catch {
    return null
  }
}

/** ffprobe 一次并缓存（同一个文件大小 + mtime 不会重探）。 */
async function probeVideo (file, ffprobe) {
  let info
  try {
    info = await stat(file)
  } catch {
    return null
  }
  const key = `${file}|${info.size}|${info.mtimeMs}`
  const cached = cacheGet(key)
  if (cached !== undefined) return cached
  let result = null
  try {
    const out = await run(ffprobe, [
      '-v', 'error', '-select_streams', 'v:0',
      '-show_entries', 'stream=width,height,avg_frame_rate',
      '-show_entries', 'format=duration',
      '-of', 'default=nw=1', file
    ])
    const get = (k) => {
      const m = new RegExp(`^${k}=(\\S+)$`, 'm').exec(out)
      return m ? m[1] : undefined
    }
    const [num, den] = (get('avg_frame_rate') ?? '0/1').split('/').map(Number)
    result = {
      duration: Number(get('duration')) || 0,
      width: Number(get('width')) || 0,
      height: Number(get('height')) || 0,
      fps: den > 0 ? Math.round(num / den) : 0,
      bytes: info.size,
      mtimeMs: info.mtimeMs
    }
    cacheSet(key, result)
  } catch {
    // 探测失败不写入缓存，避免瞬时超时/忙碌污染后续请求
    result = { duration: 0, width: 0, height: 0, fps: 0, bytes: info.size, mtimeMs: info.mtimeMs }
  }
  return result
}

/**
 * 缺封面就补一张（先用固定时刻，一道 ffmpeg 就够；引擎写的封面才是场景挑帧版）。
 * 失败返回 false，列表里 posterUrl 就是 null，前端显示占位。
 */
async function ensurePoster (dir, reelPath, duration, ffmpeg) {
  const target = path.join(dir, POSTER)
  if (existsSync(target)) return true
  if (posterInFlight.has(target)) return await posterInFlight.get(target)
  const task = (async () => {
    const tmpTarget = path.join(dir, `.poster.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp.jpg`)
    const at = Math.max(0.3, Math.min(3.4, (duration || 8) * 0.45))
    try {
      await run(ffmpeg, [
        '-y', '-v', 'error', '-ss', String(at), '-i', reelPath,
        '-frames:v', '1', '-vf', 'scale=960:-2', '-q:v', '5', tmpTarget
      ], 30000)
      await rename(tmpTarget, target)
      return existsSync(target)
    } catch {
      await rm(tmpTarget, { force: true }).catch(() => {})
      return existsSync(target)
    } finally {
      posterInFlight.delete(target)
    }
  })()
  posterInFlight.set(target, task)
  return await task
}

/** 变体标签：`highlight_reel_ACE.mp4` → `ACE`；`_修正版` → `修正版`；主成片 → 空串。 */
function variantOf (baseName) {
  const base = baseName.replace(/\.[^.]+$/, '')
  if (base === 'highlight_reel') return ''
  const stripped = base.replace(/^highlight_reel[_\-\s]*/, '')
  return stripped || base
}

/**
 * 列出作品库。
 *
 * @param {string} outputDir  out/ 根目录
 * @param {{ffprobe?:string, ffmpeg?:string}} [tools]
 * @returns {Promise<Array<object>>} 按 mtime 倒序
 */
export async function buildLibrary (outputDir, tools = {}) {
  const ffprobe = tools.ffprobe || 'ffprobe'
  const ffmpeg = tools.ffmpeg || 'ffmpeg'

  let dirs = []
  try {
    dirs = (await readdir(outputDir, { withFileTypes: true })).filter((e) => e.isDirectory())
  } catch {
    return []
  }

  const rawConc = Math.floor(Number(tools.concurrency))
  const concurrency = Number.isFinite(rawConc) && rawConc >= 1 ? Math.min(4, rawConc) : 4
  let nextIdx = 0
  const items = []
  const scanDir = async (dir) => {
    if (dir.name.startsWith('.') || dir.name === '_parity') return []
    const full = path.join(outputDir, dir.name)
    let files = []
    try {
      files = (await readdir(full)).filter((n) => VIDEO_EXT.has(path.extname(n).toLowerCase()))
    } catch {
      return []
    }
    if (files.length === 0) return []

    const sidecar = await readJson(path.join(full, SIDECAR))
    // 同一目录的若干变体共用一张封面
    const firstReel = path.join(full, files.find((n) => n === REEL_NAME) ?? files[0])
    const localItems = []

    for (const name of files.sort()) {
      const file = path.join(full, name)
      const base = name.replace(/\.[^.]+$/, '')
      const variant = variantOf(name)
      // 侧车只描述主成片；变体不套用它的杀数
      let owned = sidecar && variant === '' ? sidecar : null
      // 只有「文件确实是侧车描述的那一份」才走侧车快路：取消/崩溃时可能留下
      // 「新成片（甚至截断）+ 上一版 kills.json」，照信侧车会把坏片报成正常成片，
      // 还带着旧的时长/分辨率/杀数。fps 缺失时也回落 ffprobe，避免列表显示 0fps。
      const reelMeta = owned && owned.reel && owned.reel.duration > 0 && owned.reel.width > 0 &&
        owned.reel.height > 0 && Number(owned.reel.fps) > 0
        ? owned.reel
        : null
      let probe = null
      if (reelMeta) {
        let info
        try { info = await stat(file) } catch { continue }
        const expectedBytes = Number(reelMeta.sizeMb) > 0 ? Number(reelMeta.sizeMb) * 1024 * 1024 : 0
        const sameFile = info.size > 0 && (!expectedBytes || Math.abs(info.size - expectedBytes) <= 1024 * 1024)
        if (sameFile) {
          probe = {
            duration: reelMeta.duration,
            width: reelMeta.width,
            height: reelMeta.height,
            fps: Number(reelMeta.fps),
            bytes: info.size,
            mtimeMs: info.mtimeMs
          }
        } else {
          // 文件对不上：侧车变成「上一版的历史数据」，杀数/受害者/tier 都不能再信
          owned = null
        }
      }
      if (!probe) {
        probe = await probeVideo(file, ffprobe)
        if (!probe) continue
      }

      const duration = probe.duration
      const width = probe.width
      const height = probe.height
      const fps = probe.fps
      const hasPoster = await ensurePoster(full, owned ? file : firstReel, duration, ffmpeg)
      let posterMtime = null
      if (hasPoster) {
        try { posterMtime = (await stat(path.join(full, POSTER))).mtimeMs } catch { posterMtime = probe.mtimeMs }
      }

      localItems.push({
        id: `${dir.name}/${base}`,
        stem: dir.name,
        variant,
        title: dir.name,
        file: name,
        path: file,
        sizeMb: Math.round((probe.bytes / 1024 / 1024) * 10) / 10,
        mtime: probe.mtimeMs,
        duration: Math.round(duration * 100) / 100,
        width,
        height,
        fps,
        resolution: width >= 3800 ? '4K' : width >= 2500 ? '2K' : width >= 1900 ? '1080p' : width ? `${width}×${height}` : '',
        localId: owned?.localId ?? null,
        kills: owned ? (owned.kills?.length ?? 0) : null,
        segments: owned ? (owned.segments?.length ?? 0) : null,
        tier: owned?.tier ?? null,
        tierLabel: owned?.tier ? (TIER_LABEL[owned.tier] ?? null) : null,
        maxEngagement: owned?.maxEngagement ?? null,
        pre: owned?.pre ?? null,
        post: owned?.post ?? null,
        victims: owned ? (owned.kills ?? []).map((k) => k.victim).filter(Boolean) : [],
        killEvents: owned
          ? (owned.kills ?? []).map((k) => ({
            timeInReel: k.timeInReel,
            victim: k.victim,
            segment: k.segment,
            text: k.text
          }))
          : [],
        segmentList: owned?.segments ?? [],
        posterFile: hasPoster ? POSTER : null,
        posterMtime
      })
    }
    return localItems
  }

  const workers = Array.from({ length: Math.min(concurrency, dirs.length || 1) }, async () => {
    for (;;) {
      const idx = nextIdx++
      if (idx >= dirs.length) return
      const localItems = await scanDir(dirs[idx])
      for (const item of localItems) items.push(item)
    }
  })
  await Promise.all(workers)

  items.sort((a, b) => (b.mtime - a.mtime) || a.id.localeCompare(b.id))
  return items
}

/** 作品库的汇总数字（顶栏用）。 */
export function summarize (items) {
  const known = items.filter((i) => typeof i.kills === 'number')
  const kills = known.reduce((sum, i) => sum + i.kills, 0)
  return {
    reels: items.length,
    kills,
    killsComplete: known.length === items.length,
    unanalyzed: items.length - known.length,
    duration: Math.round(items.reduce((sum, i) => sum + (i.duration || 0), 0) * 10) / 10
  }
}
