#!/usr/bin/env node
/**
 * scripts/build-wall-prototype.mjs —— 生成「海报墙」原型的数据与封面。
 *
 * 只读 out/ 里已有的成片，产出 prototype/data.js（window.__WALL_DATA__）和
 * prototype/posters/*.jpg（每部一张 16:9 真帧）。不重新剪辑、不改成片。
 *
 * 数据来源优先级：
 *   1. out/<素材名>/kills.json —— 引擎在 --keep-work 时会写；有就用它（最准，含每杀时间点）
 *   2. docs/parity-report.json 与 out/_parity/report.json —— 金样对比留下的 kills/segments/localId
 *   3. 都没有 → 只显示时长/体积/分辨率，杀数留空（UI 上显示「—」）
 *
 * 用法：
 *   node scripts/build-wall-prototype.mjs [--out prototype] [--root out]
 */
import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { cleanupCapture, runProcess } from './lib/proc.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.dirname(HERE)

function parseArgs (argv) {
  const opts = { out: path.join(ROOT, 'prototype'), root: path.join(ROOT, 'out'), posterAt: null }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--out') opts.out = path.resolve(argv[++i])
    else if (a === '--root') opts.root = path.resolve(argv[++i])
    else if (a === '--poster-at') opts.posterAt = Number(argv[++i])
    else throw new Error(`未知参数: ${a}`)
  }
  return opts
}

const round = (n, d = 1) => Math.round(n * 10 ** d) / 10 ** d

async function probe (file) {
  const { stdout } = await runProcess('ffprobe', [
    '-v', 'error', '-select_streams', 'v:0',
    '-show_entries', 'stream=width,height,avg_frame_rate',
    '-show_entries', 'format=duration,size',
    '-of', 'default=nw=1', file
  ])
  const get = key => {
    const m = new RegExp(`^${key}=(\\S+)$`, 'm').exec(stdout)
    return m ? m[1] : undefined
  }
  const fpsRaw = get('avg_frame_rate') ?? '0/1'
  const [num, den] = fpsRaw.split('/').map(Number)
  return {
    width: Number(get('width')) || 0,
    height: Number(get('height')) || 0,
    fps: den > 0 ? Math.round(num / den) : 0,
    duration: Number(get('duration')) || 0,
    bytes: Number(get('size')) || 0
  }
}

/** 抽一张 16:9 真帧当封面（顺带当海报：竖版由 CSS 裁）。 */
async function grabPoster (file, target, atSec) {
  await fs.mkdir(path.dirname(target), { recursive: true })
  await fs.rm(target, { force: true })
  await runProcess('ffmpeg', [
    '-y', '-v', 'error', '-ss', String(Math.max(0.3, atSec)), '-i', file,
    '-frames:v', '1', '-vf', 'scale=1280:-2', '-q:v', '4', target
  ])
  return target
}

/**
 * 封面取哪一帧：优先取「场景切换」那一刻（开火/击杀瞬间通常就是一次大变化），
 * 没有明显切换就退回片长的 45%。纯粹为了让海报好看，不影响任何判定。
 */
async function pickFrameTime (file, duration) {
  const fallback = Math.max(0.4, duration * 0.45)
  try {
    const { stderr } = await runProcess('ffmpeg', [
      '-v', 'info', '-an', '-i', file,
      '-vf', "select='gt(scene,0.28)',metadata=print",
      '-f', 'null', '-'
    ])
    const times = []
    let lastTime = null
    for (const line of stderr.split(/\r?\n/)) {
      const t = /pts_time:([\d.]+)/.exec(line)
      if (t) { lastTime = Number(t[1]); continue }
      const s = /lavfi\.scene_score=([\d.]+)/.exec(line)
      if (s && lastTime !== null) times.push({ t: lastTime, score: Number(s[1]) })
    }
    // 只取 15%–85% 区间：片头片尾（转场/黑场）不适合当封面
    const lo = duration * 0.15
    const hi = duration * 0.85
    const candidates = times.filter(x => x.t >= lo && x.t <= hi)
    if (candidates.length > 0) {
      candidates.sort((a, b) => b.score - a.score)
      return { at: Math.min(candidates[0].t + 0.12, duration - 0.1), why: `scene ${candidates[0].score.toFixed(2)}` }
    }
  } catch {}
  return { at: fallback, why: 'fallback 45%' }
}

async function readJson (file) {
  try {
    return JSON.parse((await fs.readFile(file, 'utf8')).replace(/^\uFEFF/, ''))
  } catch {
    return null
  }
}

/** parity 报告：把 source（Valorant xxx.DVR.mp4）映射到素材名，收集 kills/segments/localId。 */
async function loadKnowledge () {
  const byStem = new Map()
  for (const file of [path.join(ROOT, 'docs', 'parity-report.json'), path.join(ROOT, 'out', '_parity', 'report.json')]) {
    const data = await readJson(file)
    if (!data?.report) continue
    for (const item of data.report) {
      const stem = String(item.source ?? '').replace(/^Valorant\s+/, '').replace(/\.DVR\.mp4$/i, '')
      if (!stem) continue
      const prev = byStem.get(stem) ?? {}
      byStem.set(stem, {
        kills: item.kills ?? prev.kills,
        segments: item.segments ?? prev.segments,
        localId: item.localId ?? prev.localId,
        source: item.source ?? prev.source
      })
    }
  }
  return byStem
}

const VARIANT_HINTS = [
  { re: /ACE/i, label: 'ACE 版' },
  { re: /修正版/, label: '修正版' },
  { re: /三合一/, label: '三合一' },
  { re: /转场版/, label: '转场版' }
]

function variantOf (file) {
  for (const hint of VARIANT_HINTS) if (hint.re.test(path.basename(file))) return hint.label
  return ''
}

function dateLabel (mtimeMs) {
  const d = new Date(mtimeMs)
  const pad = n => String(n).padStart(2, '0')
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

async function main () {
  const opts = parseArgs(process.argv.slice(2))
  const knowledge = await loadKnowledge()
  const reels = []

  let dirs = []
  try {
    dirs = (await fs.readdir(opts.root, { withFileTypes: true })).filter(e => e.isDirectory())
  } catch {
    throw new Error(`成片目录不可读: ${opts.root}`)
  }

  for (const dir of dirs.sort((a, b) => a.name.localeCompare(b.name))) {
    const dirPath = path.join(opts.root, dir.name)
    let files = []
    try {
      files = (await fs.readdir(dirPath)).filter(n => n.toLowerCase().endsWith('.mp4')).sort()
    } catch { continue }

    for (const name of files) {
      const file = path.join(dirPath, name)
      const stat = await fs.stat(file)
      const meta = await probe(file)
      const stem = dir.name
      const known = knowledge.get(stem) ?? {}
      const killsJson = await readJson(path.join(dirPath, 'kills.json'))
      // 引擎写下的 kills.json 最可信；没有就退回 parity 报告
      const kills = killsJson?.kills?.length ?? known.kills ?? null
      const segments = killsJson ? undefined : known.segments ?? null
      const localId = killsJson?.localId ?? known.localId ?? null
      const variant = variantOf(file)
      const id = `r${String(reels.length + 1).padStart(2, '0')}`

      const posterName = `${id}.jpg`
      const picked = opts.posterAt
        ? { at: Math.min(opts.posterAt, Math.max(0.4, meta.duration * 0.35)), why: 'fixed' }
        : await pickFrameTime(file, meta.duration)
      await grabPoster(file, path.join(opts.out, 'posters', posterName), picked.at)

      reels.push({
        id,
        // 目录名就是素材名：`2026.11.21 - 23.24.02.04`
        stem,
        title: stem,
        variant,
        file: path.relative(ROOT, file).replace(/\\/g, '/'),
        poster: `posters/${posterName}`,
        posterAt: round(picked.at, 2),
        posterWhy: picked.why,
        sizeMb: round(meta.bytes / 1024 / 1024),
        duration: round(meta.duration, 2),
        width: meta.width,
        height: meta.height,
        fps: meta.fps,
        resolution: meta.width >= 2500 ? '2K' : meta.width >= 1900 ? '1080p' : `${meta.width}×${meta.height}`,
        mtime: stat.mtimeMs,
        createdAt: dateLabel(stat.mtimeMs),
        kills,
        segments,
        localId,
        // 设计稿的 tier 需要「单场交战击杀数」，这里没有每杀时间点就先留空，
        // 由前端按「杀数 + 段数」降级显示（段数为 1 且 5 杀才敢标 ACE）。
        tier: segments === 1 && kills >= 5 ? 'ace' : segments === 1 && kills === 4 ? '4k' : null
      })
    }
  }

  reels.sort((a, b) => b.mtime - a.mtime)

  const payload = {
    generatedAt: new Date().toISOString(),
    root: opts.root,
    totals: {
      reels: reels.length,
      kills: reels.reduce((sum, r) => sum + (r.kills ?? 0), 0),
      duration: round(reels.reduce((sum, r) => sum + r.duration, 0), 1)
    },
    reels
  }

  await fs.mkdir(opts.out, { recursive: true })
  await fs.writeFile(path.join(opts.out, 'data.js'),
    `// 由 scripts/build-wall-prototype.mjs 生成，别手改\nwindow.__WALL_DATA__ = ${JSON.stringify(payload, null, 2)}\n`, 'utf8')
  await fs.writeFile(path.join(opts.out, 'data.json'), JSON.stringify(payload, null, 2), 'utf8')

  console.log(`成片 ${reels.length} 部 → ${path.relative(ROOT, opts.out)}`)
  for (const r of reels) {
    const info = [r.duration + 's', r.sizeMb + 'MB', r.resolution, r.kills === null ? '杀数未知' : `${r.kills} 杀`, r.segments === null ? '' : `${r.segments} 段`, r.variant].filter(Boolean)
    console.log(`  ${r.id}  ${r.stem}${r.variant ? ` [${r.variant}]` : ''}  ${info.join(' · ')}`)
  }
}

main()
  .catch(err => {
    process.stderr.write(`[build-wall-prototype.mjs] ${err?.message ?? err}\n`)
    process.exitCode = 1
  })
  .finally(() => cleanupCapture())
