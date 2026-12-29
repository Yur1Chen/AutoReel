/**
 * AutoReel 的 Host 半：一个工具、一个后台作业生产者、几条本机 HTTP 路由。
 *
 * 设计要点（见 docs/PLUGIN-PLAN.md）：
 * - 引擎是 scripts/highlight.mjs 的 --machine 模式，本文件只解释事件；
 * - 长任务走 ctx.jobs（有进度、可取消、不阻塞 tool 调用到底）；
 * - 浏览器侧数据走 ctx.webServer 路由（自定义 @Remote 需要 typert 代码生成，bundle 用不了）。
 */
import path from 'node:path'
import { existsSync, readFileSync, writeFileSync, mkdirSync, statSync, realpathSync, renameSync, unlinkSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { execFile, spawn } from 'node:child_process'
import { stat, rm } from 'node:fs/promises'
import os from 'node:os'
import { runPipeline } from './lib/engine.js'
import { sendJson, sendText, readJsonBody, serveFile } from './lib/http.js'
import { listReplays, latestReplay, stemOf } from './lib/replays.js'
import { buildLibrary, summarize } from './lib/library.js'

// 「源码目录（link）」方式安装时，模块 URL 会落在 profile 的 junction 上
// （...\.dsh\profiles\<p>\node_modules\@local\auto-reel）；不还原成真实目录的话，
// HERE 下面的 engine/、bin/ 和 REPO 下面的 scripts/、kfocr/、out/ 全都找不到，
// 插件会报「OCR 可执行文件不存在」。
const HERE = (() => {
  const dir = path.dirname(fileURLToPath(import.meta.url))
  try {
    return realpathSync(dir)
  } catch {
    return dir
  }
})()
const REPO = path.resolve(HERE, '..')
const REEL_NAME = 'highlight_reel.mp4'
// 版本号直接读 package.json：两处各写一份迟早对不上（0.3.0 就撞过一次，
// /health 还在报旧版本号）。
const VERSION = (() => {
  try {
    return JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')).version
  } catch {
    return '0.0.0'
  }
})()
// webServer 的 prefix 匹配是 `pathname === prefix || startsWith(prefix + '/')`，
// 所以注册值不能带尾斜杠；拼 URL 时才加。
const MEDIA_ROUTE = '/autoreel/media'
const MEDIA_PREFIX = `${MEDIA_ROUTE}/`
// media 路由放行的后缀：成片视频 + 封面图（作品库/海报墙要读后者）
const MEDIA_EXT = new Set(['.mp4', '.m4v', '.jpg', '.jpeg', '.png', '.webp'])
const RUNS_ROUTE = '/autoreel/api/runs'

/** 插件名（Loader 行 id 由 cordis.patch.yml 决定，这里只给作业与日志用）。 */
export const name = 'auto-reel'
/**
 * Cordis 要求声明后才能取服务（否则报 `cannot get property "..." without inject`）。
 * 三个服务都是这个 Web/Desktop 组合里的常驻项：没有它们，这个插件本来也没意义。
 */
export const inject = ['tools', 'webServer', 'jobs']

function pick (value, fallback) {
  return typeof value === 'string' && value.trim() ? value.trim() : fallback
}

/** 第一个存在的候选路径；都没有就返回 fallback（用于"仓库布局"和"打包布局"二选一）。 */
function firstExisting (candidates, fallback) {
  for (const candidate of candidates) {
    if (candidate && existsSync(candidate)) return candidate
  }
  return fallback
}

function positive (value, fallback) {
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? n : fallback
}

/** 配置合并：patch 里的 config 覆盖默认值，默认值优先找包内自带的那份。 */
function resolveConfig (raw) {
  const c = raw && typeof raw === 'object' ? raw : {}
  const home = process.env.USERPROFILE || process.env.HOME || ''
  const localAppData = process.env.LOCALAPPDATA || home
  return {
    replaysDir: pick(c.replaysDir, home ? path.join(home, 'Videos', 'VALORANT') : ''),
    // 仓库布局用 <repo>/out（和 CLI 产物放在一起）；打包安装时回落到用户目录。
    outputDir: pick(c.outputDir, firstExisting(
      [path.join(REPO, 'out')],
      path.join(localAppData, 'AutoReel', 'out')
    )),
    // 打包版把引擎放在 <包>/engine，仓库版在 <repo>/scripts。
    engineScript: pick(c.engineScript, firstExisting(
      [path.join(HERE, 'engine', 'highlight.mjs'), path.join(REPO, 'scripts', 'highlight.mjs')],
      path.join(REPO, 'scripts', 'highlight.mjs')
    )),
    // Electron 的 process.execPath 是 electron.exe，spawn 时靠 ELECTRON_RUN_AS_NODE 当 node 用
    nodePath: pick(c.nodePath, process.execPath),
    ocrExe: pick(c.ocrExe, firstExisting(
      [path.join(HERE, 'bin', 'kfocr.exe'), path.join(REPO, 'kfocr', 'target', 'release', 'kfocr.exe')],
      path.join(REPO, 'kfocr', 'target', 'release', 'kfocr.exe')
    )),
    modelsDir: pick(c.modelsDir, process.env.TACK_OCR_MODELS || firstExisting(
      [path.join(HERE, 'models')],
      ''
    )),
    scanFps: positive(c.scanFps, 2),
    chunkSize: positive(c.chunkSize, 60),
    waitSeconds: positive(c.waitSeconds, 45),
    localId: pick(c.localId, 'auto'),
    // 可被界面覆盖的默认值：空 = 每次用回放目录里最新的一条
    sourcePath: pick(c.sourcePath, ''),
    pre: numberInRange(c.pre, 0, 10, 3.5),
    post: numberInRange(c.post, 0, 10, 1.5),
    keepWork: c.keepWork === true,
    // 速度开关（默认都是「与历史成片一致」的那一档，只在配置里显式打开才换档）：
    //   encoder=libx264 是默认档（0.3.0 复核过成片逐字节可复现）；nvenc 快约 10%，但同画质文件更大
    //   fastCopy 走 -c copy 无损直剪，切片从 9s 掉到 0.6s，代价是段落对齐关键帧、体积约 2×
    //   extract=keyframe 只解关键帧（GOP 够密时快 7×），但取样帧可能差一个 GOP，判定会有出入
    encoder: pick(c.encoder, 'libx264'),
    fastCopy: c.fastCopy === true,
    extract: pick(c.extract, 'full'),
    speedMode: c.speedMode === 'fast' || c.fastCopy === true || c.extract === 'keyframe' ? 'fast' : 'standard',
    ocrJobs: Math.floor(positive(c.ocrJobs, 0)),
    cutJobs: Math.floor(positive(c.cutJobs, 1)),
    // 页面以 file:// 载入时浏览器的 Origin 是 "null"，同源校验会 403；确认需要这种打开方式才开。
    allowFileOrigin: c.allowFileOrigin === true
  }
}

/** 读配置里的数字并夹到 [min, max]；非法值用默认。 */
function numberInRange (value, min, max, fallback) {
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(min, n))
}

// ── 界面可改的设置 ────────────────────────────────────────────────
// 存在用户目录下的 JSON，而不是回写 profile 的 cordis.patch.yml：
// 插件是 bundle 插入行，配置编辑器只编辑 profile 自己的 Include，改不到它；
// 这里做一层「设置文件覆盖配置默认值」，保存即时生效，不用重启插件。
const SETTINGS_FILE = path.join(
  process.env.LOCALAPPDATA || path.join(os.homedir(), '.config'),
  'AutoReel',
  'settings.json'
)

function loadStoredSettings () {
  try {
    const parsed = JSON.parse(readFileSync(SETTINGS_FILE, 'utf8'))
    return parsed && typeof parsed === 'object' ? parsed : {}
  } catch {
    return {}
  }
}

function saveStoredSettings (value) {
  mkdirSync(path.dirname(SETTINGS_FILE), { recursive: true })
  const tmpFile = `${SETTINGS_FILE}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`
  writeFileSync(tmpFile, JSON.stringify(value, null, 2), 'utf8')
  const retryable = new Set(['EPERM', 'EACCES', 'EBUSY'])
  const sleepBuf = new Int32Array(new SharedArrayBuffer(4))
  try {
    for (let attempt = 0; ; attempt++) {
      try {
        renameSync(tmpFile, SETTINGS_FILE)
        return
      } catch (error) {
        if (attempt >= 3 || !retryable.has(error?.code)) throw error
        Atomics.wait(sleepBuf, 0, 0, 30 * (attempt + 1))
      }
    }
  } catch (error) {
    try { unlinkSync(tmpFile) } catch {}
    throw error
  }
}

/** 只接受已知字段，避免设置文件里塞进任意东西。 */
function sanitizeSettings (patch) {
  const out = {}
  if (typeof patch.replaysDir === 'string') out.replaysDir = patch.replaysDir.trim()
  if (typeof patch.sourcePath === 'string') out.sourcePath = patch.sourcePath.trim()
  if (typeof patch.outputDir === 'string') out.outputDir = patch.outputDir.trim()
  if (patch.pre !== undefined) out.pre = String(patch.pre).trim() === '' ? NaN : Number(patch.pre)
  if (patch.post !== undefined) out.post = String(patch.post).trim() === '' ? NaN : Number(patch.post)
  if (typeof patch.speedMode === 'string') out.speedMode = patch.speedMode.trim()
  return out
}

/** 校验并补全候选设置；失败抛出面向用户的错误。 */
function validateSettings (next) {
  const pre = Number(next.pre)
  const post = Number(next.post)
  if (!Number.isFinite(pre) || pre < 0 || pre > 10) throw new Error('击杀前秒数需要 0–10')
  if (!Number.isFinite(post) || post < 0 || post > 10) throw new Error('击杀后秒数需要 0–10')
  if (typeof next.replaysDir !== 'string' || !next.replaysDir.trim()) throw new Error('回放目录不能为空')
  if (typeof next.outputDir !== 'string' || !next.outputDir.trim()) throw new Error('输出目录不能为空')
  if (!path.isAbsolute(next.replaysDir)) throw new Error('回放目录需要绝对路径')
  if (!existsSync(next.replaysDir)) throw new Error(`回放目录不存在: ${next.replaysDir}`)
  if (!path.isAbsolute(next.outputDir)) throw new Error('输出目录需要绝对路径')
  mkdirSync(next.outputDir, { recursive: true })
  if (next.sourcePath) {
    if (!path.isAbsolute(next.sourcePath)) throw new Error('回放文件需要绝对路径')
    if (!existsSync(next.sourcePath)) throw new Error(`回放文件不存在: ${next.sourcePath}`)
    if (!statSync(next.sourcePath).isFile()) throw new Error(`回放文件不是文件: ${next.sourcePath}`)
  }
  const speedMode = next.speedMode === 'fast' ? 'fast' : (next.speedMode === undefined || next.speedMode === 'standard' ? 'standard' : null)
  if (!speedMode) throw new Error('速度模式仅支持 standard 或 fast')
  return { ...next, pre, post, speedMode }
}

/**
 * 探测一个命令能不能跑。
 *
 * 用异步 execFile 而不是 execFileSync：/health 是未鉴权的 GET，同步探测会把整个宿主
 * 事件循环钉住（子进程冷启动、网络盘上最坏十几秒），而它只是诊断接口。
 */
function probe (command, args, env) {
  return new Promise((resolve) => {
    execFile(command, args, {
      timeout: 5000,
      windowsHide: true,
      stdio: 'ignore',
      ...(env ? { env: { ...process.env, ...env } } : {})
    }, (error) => {
      if (!error) { resolve({ ok: true }); return }
      const code = error.code
      resolve({ ok: false, error: code === 'ENOENT' ? '未找到该命令' : String(error.message).split('\n')[0] })
    })
  })
}

async function probeFile (file) {
  try {
    const info = await stat(file)
    return info.isFile() ? { ok: true } : { ok: false, error: '不是文件' }
  } catch {
    return { ok: false, error: '不存在' }
  }
}

async function probeDir (dir) {
  try {
    const info = await stat(dir)
    return info.isDirectory() ? { ok: true } : { ok: false, error: '不是目录' }
  } catch {
    return { ok: false, error: '不存在' }
  }
}

/** 把相对路径解析到 root 下；若越界则返回 null。 */
function resolveWithin (rootDir, ...parts) {
  const root = path.resolve(rootDir)
  const rootPrefix = root.endsWith(path.sep) ? root : root + path.sep
  const target = parts.length > 0 ? path.resolve(root, ...parts) : root
  return target === root || target.startsWith(rootPrefix) ? target : null
}

/** 从 prefix 路由的 req.url 中解出解码后的后缀；编码非法时返回 null。 */
function routeSuffix (reqUrl, prefix) {
  try {
    return decodeURIComponent(new URL(reqUrl, 'http://localhost').pathname.slice(prefix.length).replace(/^\/+/, ''))
  } catch {
    return null
  }
}

function clamp (value, min, max) {
  return Math.min(max, Math.max(min, value))
}

export function apply (ctx, config) {
  const cfg = resolveConfig(config)
  // 设置文件覆盖配置默认值；读坏了就退回配置，不影响插件启动
  const persisted = sanitizeSettings(loadStoredSettings())
  const settings = {
    replaysDir: pick(persisted.replaysDir, cfg.replaysDir),
    sourcePath: typeof persisted.sourcePath === 'string' ? persisted.sourcePath : cfg.sourcePath,
    outputDir: pick(persisted.outputDir, cfg.outputDir),
    pre: numberInRange(persisted.pre, 0, 10, cfg.pre),
    post: numberInRange(persisted.post, 0, 10, cfg.post),
    speedMode: persisted.speedMode === 'fast' ? 'fast' : (persisted.speedMode === 'standard' ? 'standard' : cfg.speedMode)
  }

  /** jobId -> 运行记录。作业结算后仍保留，供卡片/接口读取结果。 */
  const runs = new Map()
  let latestId = null
  let activeId = null
  let localSeq = 0

  function remember (rec) {
    runs.set(rec.id, rec)
    latestId = rec.id
    if (runs.size > 30) {
      for (const key of runs.keys()) {
        if (runs.size <= 20) break
        if (key === latestId || key === activeId) continue
        runs.delete(key)
      }
    }
  }

  function applyEvent (rec, event, job) {
    switch (event.ev) {
      case 'stage':
        rec.stage = event.name ?? rec.stage
        rec.progress = event.text ?? rec.progress
        break
      case 'media':
        // 引擎按 ffprobe 读到的分辨率算出的 ROI（默认按高度相对 1440p 等比缩放）
        rec.media = {
          width: event.width,
          height: event.height,
          fps: event.fps,
          scale: event.scale,
          profile: event.profile,
          roi: event.roi
        }
        break
      case 'progress':
        if (typeof event.pct === 'number') rec.pct = event.pct
        rec.progress = event.text ?? rec.progress
        break
      case 'localId':
        rec.localId = event.id ?? rec.localId
        break
      case 'kills':
        rec.kills = Array.isArray(event.kills) ? event.kills : []
        break
      case 'segments':
        rec.segments = Array.isArray(event.segments) ? event.segments : []
        break
      case 'result':
        rec.status = 'completed'
        rec.pct = 100
        rec.output = typeof event.output === 'string' ? event.output : rec.output
        rec.duration = event.duration ?? rec.duration
        rec.width = event.width ?? rec.width
        rec.height = event.height ?? rec.height
        rec.sizeMb = event.sizeMb ?? rec.sizeMb
        rec.elapsed = event.elapsed ?? rec.elapsed
        rec.localId = event.localId ?? rec.localId
        rec.progress = '完成'
        break
      default:
        return
    }
    if (job && typeof job.updateProgress === 'function') {
      const pct = Math.round(rec.pct ?? 0)
      try {
        job.updateProgress(`${pct}%${rec.progress ? ` ${rec.progress}` : ''}`)
      } catch {
        // 作业已结束/被回收：进度上报失败不影响引擎继续跑，结果仍能从 run 记录读
      }
    }
  }

  /** 真正起进程；job 为 null 时是"没有作业服务"的降级路径。 */
  function launch (request, job) {
    const stem = stemOf(request.source)
    const outDir = path.join(request.outputDir || settings.outputDir, stem)
    const pre = numberInRange(request.pre, 0, 10, settings.pre)
    const post = numberInRange(request.post, 0, 10, settings.post)
    const speedMode = request.speedMode === 'fast' ? 'fast' : (request.speedMode === 'standard' ? 'standard' : settings.speedMode)
    if (!existsSync(cfg.engineScript)) {
      throw new Error(`引擎脚本不存在: ${cfg.engineScript}`)
    }
    const runId = job ? job.id : `local-${++localSeq}`
    const workRoot = path.resolve(os.tmpdir(), 'AutoReel')
    const safeStem = stem.replace(/[\\/:*?"<>|]+/g, '_').replace(/^\.+$/, '') || 'run'
    const safeId = String(runId).replace(/[^a-zA-Z0-9._-]+/g, '_') || 'run'
    const candidateWork = path.join(workRoot, `${safeStem}-${safeId}`)
    const workDir = resolveWithin(workRoot, path.basename(candidateWork))
    const isolatedWorkDir = workDir && workDir !== workRoot ? workDir : null

    const rec = {
      id: runId,
      label: `auto-reel ${path.basename(request.source)}`,
      source: request.source,
      stem,
      outDir,
      workDir: isolatedWorkDir,
      engine: 'js',
      pre,
      post,
      status: 'running',
      stage: null,
      pct: 0,
      progress: '启动中',
      localId: request.localId,
      media: null,
      kills: [],
      segments: [],
      output: null,
      error: null,
      canceled: false,
      startedAt: Date.now(),
      finishedAt: null,
      duration: null,
      width: null,
      height: null,
      sizeMb: null,
      elapsed: null,
      log: []
    }
    activeId = rec.id
    remember(rec)

    const pipeline = runPipeline({
      nodePath: cfg.nodePath,
      scriptPath: cfg.engineScript,
      source: request.source,
      outDir,
      scanFps: cfg.scanFps,
      chunkSize: cfg.chunkSize,
      pre,
      post,
      localId: request.localId,
      roi: request.roi,
      ocrExe: cfg.ocrExe,
      ...(isolatedWorkDir ? { workDir: isolatedWorkDir } : {}),
      // kfocr 只认 --models 参数或 TACK_OCR_MODELS 环境变量
      env: cfg.modelsDir ? { ...process.env, TACK_OCR_MODELS: cfg.modelsDir } : undefined,
      keepWork: cfg.keepWork,
      encoder: cfg.encoder,
      // 面板/工具显式选了「标准」就真的走逐帧精确，不再继承配置里的 fastCopy/extract：
      // 否则 UI 上写着「标准（逐帧精确）」，产物却是 -c copy 的关键帧对齐（文案与产物不符）。
      // resolveConfig() 里已经做过一次「配了 fastCopy/extract=keyframe 就默认 fast」的换算。
      fastCopy: speedMode === 'fast',
      extract: speedMode === 'fast' ? 'keyframe' : 'full',
      ocrJobs: cfg.ocrJobs,
      cutJobs: cfg.cutJobs
    }, {
      // 这两个回调在子进程 stdout 的 data 监听器里同步执行：宿主回收作业/取消后
      // job.updateProgress / job.append 可能抛异常，一旦冒出去就是 uncaughtException
      // （不是 Promise rejection），会带走整个 Host 进程。
      onEvent: (event) => {
        try {
          applyEvent(rec, event, job)
        } catch (error) {
          rec.log.push(`[plugin] 事件处理失败: ${String(error?.message ?? error)}`)
        }
      },
      onLog: (line) => {
        try {
          rec.log.push(line)
          if (rec.log.length > 200) rec.log.shift()
          if (job && typeof job.append === 'function') job.append(`${line}\n`, { channel: 'log' })
        } catch (error) {
          rec.log.push(`[plugin] 日志上报失败: ${String(error?.message ?? error)}`)
        }
      }
    })

    /** 面板上的「取消」：置取消标记并杀掉引擎进程。 */
    rec.cancelRun = () => {
      rec.canceled = true
      pipeline.cancel()
    }

    const finished = pipeline.done.then(async ({ code, error }) => {
      rec.finishedAt = Date.now()
      if (rec.status !== 'completed') {
        rec.status = rec.canceled ? 'killed' : 'failed'
        if (rec.canceled) {
          rec.progress = '已取消'
          rec.error = null
        } else {
          const tail = rec.log.filter((line) => line.trim()).slice(-1)[0]
          rec.error = error || `引擎退出码 ${code}${tail ? `：${tail}` : ''}`
          rec.progress = rec.error
        }
      }
      if (rec.canceled && !cfg.keepWork && rec.workDir) {
        // taskkill /T /F 强杀会跳过引擎自清理；在释放 activeId 前校验边界并重试删除本 run 专属目录
        const workRoot = path.resolve(os.tmpdir(), 'AutoReel')
        const rel = path.relative(workRoot, rec.workDir)
        const safeWork = rel && !rel.startsWith('..') && !path.isAbsolute(rel)
          ? resolveWithin(workRoot, rel)
          : null
        if (safeWork && safeWork !== workRoot) {
          for (let attempt = 0; attempt < 3; attempt++) {
            try {
              await rm(safeWork, { recursive: true, force: true })
              break
            } catch {
              await new Promise((resolve) => setTimeout(resolve, 200))
            }
          }
        }
      }
      if (activeId === rec.id) activeId = null
      if (rec.status === 'completed' && rec.output) {
        const tail = rec.log.filter((line) => line.trim())
        rec.elapsed = rec.elapsed ?? Math.round((rec.finishedAt - rec.startedAt) / 100) / 10
        if (tail.length > 0) rec.log = tail.slice(-80)
      }
      return {
        status: rec.status === 'completed' ? 'completed' : (rec.status === 'killed' ? 'killed' : 'failed'),
        ...(rec.error ? { detail: rec.error } : {}),
        result: JSON.stringify(publicRun(rec))
      }
    })

    return { rec, pipeline, finished }
  }

  /** 起一次剪辑；重复请求会被 activeId 拦住（OCR 吃满 CPU，串行更稳）。 */
  function startRun (request) {
    if (activeId) {
      const active = runs.get(activeId)
      throw new Error(`已有剪辑任务在跑（${activeId}：${active?.progress ?? '准备中'}），等它结束或先 job_kill。`)
    }
    if (ctx.jobs && request.sessionId) {
      let started = null
      const id = ctx.jobs.start({
        kind: 'auto-reel',
        label: `auto-reel ${path.basename(request.source)}`,
        owner: request.sessionId,
        ...(request.toolCall ? { toolCall: request.toolCall } : {}),
        run (job) {
          started = launch(request, job)
          return {
            cancel: () => {
              started.rec.canceled = true
              started.pipeline.cancel()
            },
            done: started.finished
          }
        }
      })
      if (!started) throw new Error('作业启动失败')
      return { id, rec: started.rec, finished: started.finished }
    }
    const started = launch(request, null)
    return { id: null, rec: started.rec, finished: started.finished }
  }

  function publicRun (rec, base = '') {
    return {
      id: rec.id,
      label: rec.label,
      source: rec.source,
      stem: rec.stem,
      engine: rec.engine,
      pre: rec.pre,
      post: rec.post,
      status: rec.status,
      stage: rec.stage,
      pct: rec.pct,
      progress: rec.progress,
      localId: rec.localId,
      media: rec.media,
      kills: rec.kills,
      segments: rec.segments,
      output: rec.output,
      // run 维度的媒体地址：面板可能用未保存的 outputDir 起任务，按素材名拼会指错目录
      mediaUrl: rec.output ? `${base}${MEDIA_PREFIX}run/${encodeURIComponent(rec.id)}/${REEL_NAME}` : null,
      error: rec.error,
      startedAt: rec.startedAt,
      finishedAt: rec.finishedAt,
      duration: rec.duration,
      width: rec.width,
      height: rec.height,
      sizeMb: rec.sizeMb,
      elapsed: rec.elapsed,
      log: rec.log.slice(-12)
    }
  }

  async function resolveSource (value) {
    const raw = typeof value === 'string' ? value.trim() : ''
    if (raw && raw !== 'latest') {
      const abs = path.isAbsolute(raw) ? raw : path.resolve(raw)
      const info = await stat(abs).catch(() => null)
      if (!info || !info.isFile()) throw new Error(`源录像不存在: ${raw}`)
      return abs
    }
    // 面板里存了「指定回放」就用它；没有或用 latest 时退回目录里最新的一条
    if (settings.sourcePath && existsSync(settings.sourcePath)) {
      const info = await stat(settings.sourcePath).catch(() => null)
      if (info && info.isFile()) return settings.sourcePath
    }
    const latest = await latestReplay(settings.replaysDir)
    return latest.path
  }

  /** 工具结果：前面是一段 key: value，卡片照它渲染，模型读下面的人话。 */
  function formatResult (rec) {
    const kills = rec.kills ?? []
    const segments = rec.segments ?? []
    const lines = []
    lines.push(`AutoReel — ${rec.stem}`)
    lines.push(`job: ${rec.id}`)
    lines.push(`engine: ${rec.engine ?? '?'}`)
    lines.push(`pre/post: ${rec.pre ?? '?'}s / ${rec.post ?? '?'}s`)
    lines.push(`status: ${rec.status}`)
    lines.push(`progress: ${Math.round(rec.pct ?? 0)}% ${rec.progress ?? ''}`.trimEnd())
    lines.push(`source: ${rec.source}`)
    if (rec.output) lines.push(`output: ${rec.output}`)
    if (rec.media) {
      lines.push(`media: ${rec.media.width}x${rec.media.height} @${rec.media.fps}fps  profile=${rec.media.profile}  scale=${rec.media.scale}`)
    }
    lines.push(`localId: ${rec.localId}`)
    if (rec.status === 'completed') {
      lines.push(`kills: ${kills.length}  segments: ${segments.length}  duration: ${rec.duration ?? '?'}s  sizeMb: ${rec.sizeMb ?? '?'}  elapsed: ${rec.elapsed ?? '?'}s`)
    }
    if (rec.error) lines.push(`error: ${rec.error}`)
    if (rec.status !== 'completed') {
      lines.push('')
      lines.push('任务还在后台跑：用 job_output 收集结果（job id 见上），或 job_kill 取消。')
    }
    if (kills.length > 0) {
      lines.push('')
      lines.push('—— 击杀明细 ——')
      for (const kill of kills.slice(0, 30)) {
        lines.push(`${String(kill.t).padStart(6)}s  ${kill.text}${kill.slot !== undefined ? `  (slot ${kill.slot})` : ''}`)
      }
      if (kills.length > 30) lines.push(`… 另有 ${kills.length - 30} 条`)
    }
    if (segments.length > 0) {
      lines.push('')
      lines.push('—— 剪辑分段 ——')
      for (const seg of segments) {
        lines.push(`${String(seg.start).padStart(7)}s → ${String(seg.end).padStart(7)}s  ${seg.text}`)
      }
    }
    return lines.join('\n')
  }

  // ── 工具 ────────────────────────────────────────────────────
  ctx.effect(() => ctx.tools.register({
    name: 'auto_reel',
    description: [
      '从 NVIDIA 即时回放里按击杀信息栏 OCR 自动剪出击杀集锦（Valorant）。',
      '抽帧 → OCR → 重建击杀事件 → 切片 → 拼接，产出一个 highlight_reel.mp4。',
      '本机玩家 ID 默认自动识别；识别不出来会报错，此时用 localId 显式指定。',
      '耗时长（120s 素材默认档约 20s，全开快档约 6s），默认阻塞到 45s，没跑完就返回作业 id，用 job_output 继续收。'
    ].join(''),
    parameters: {
      type: 'object',
      properties: {
        source: {
          type: 'string',
          description: '回放文件路径；省略或写 latest 就用回放目录里最新的一条 .DVR。'
        },
        localId: {
          type: 'string',
          description: '本机玩家 ID；默认 auto（从行首黄色头像框推断）。'
        },
        roi: {
          type: 'string',
          description: '击杀条 ROI，格式 "x,w,h,y1,y2,y3"（源视频像素），默认 auto：按视频分辨率相对 1440p 等比缩放、横向贴右边缘。只有自动 ROI 识别不到击杀时才需要显式指定。'
        },
        waitSeconds: {
          type: 'number',
          description: '阻塞等待上限秒数，默认 45；超时返回仍在跑的作业 id。'
        }
      },
      required: []
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: String(value) }]
    },
    async execute (args, exec) {
      const a = args && typeof args === 'object' ? args : {}
      const source = await resolveSource(a.source)
      const localId = typeof a.localId === 'string' && a.localId.trim() ? a.localId.trim() : cfg.localId
      const roi = typeof a.roi === 'string' && a.roi.trim() && a.roi.trim() !== 'auto' ? a.roi.trim() : 'auto'
      const waitSeconds = clamp(positive(a.waitSeconds, cfg.waitSeconds), 5, 600)
      const sessionId = exec?.agent?.session?.id
      const toolCall = exec?.callId
        ? { callId: exec.callId, rootCallId: exec.rootCallId ?? exec.callId }
        : undefined

      const started = startRun({ source, localId, roi, sessionId, toolCall })
      if (started.id && ctx.jobs && sessionId) {
        try {
          await ctx.jobs.wait(started.id, waitSeconds * 1000, sessionId, exec?.signal)
        } catch {
          // 取消/超时：把当前进度交回去，作业本身继续跑
        }
      } else {
        await started.finished
      }
      return formatResult(started.rec)
    }
  }))

  // ── 路由 ────────────────────────────────────────────────────
  // 路由只服务本机页面（docs/PLUGIN-PLAN.md 「路由只服务本机：校验 Origin/Host」）：
  //   1. 带 Origin 的请求必须等于宿主声明的 origin（`ctx.webServer.getOrigin()`）；
  //      宿主没声明时退回「Origin 与 Host 自洽 + Host 是回环」，绝不采信请求自带的 Host；
  //   2. 会改状态的方法要求 application/json —— 跨站的表单/纯文本 POST 连 preflight 都过不了；
  //   3. 只有通过校验才回填 Access-Control-Allow-Origin，不再无脑放开 `*`。
  const LOOPBACK_HOST = /^(localhost|127\.0\.0\.1|\[::1\]|\[::ffff:127\.0\.0\.1\])(:\d+)?$/i

  const declaredOrigin = () => {
    try {
      const value = typeof ctx.webServer.getOrigin === 'function' ? ctx.webServer.getOrigin() : null
      return typeof value === 'string' && value.trim() ? value.trim().replace(/\/+$/, '') : null
    } catch {
      return null
    }
  }

  /** 视频直连本机 HTTP origin，绕过 Electron 自定义协议（如 dsh-app://）导致的 <video> 无法 Range seek。 */
  const mediaBase = (req) => {
    const origin = declaredOrigin()
    if (origin && /^https?:\/\//i.test(origin)) return origin
    const host = String(req?.headers?.host || '')
    return LOOPBACK_HOST.test(host) ? `http://${host}` : ''
  }

  /** 只取 URL 的 host 部分，用于把「声明的 origin」折算成允许的 Host。 */
  const hostOf = (url) => {
    try {
      return new URL(url).host
    } catch {
      return null
    }
  }

  const deny = (res, status, text) => {
    sendText(res, status, text)
    return false
  }

  const allowRequest = (req, res) => {
    const headers = req.headers || {}
    const origin = headers.origin
    const declared = declaredOrigin()
    const host = String(headers.host || '')

    // Host 校验对所有请求生效（包括不带 Origin 的同源 GET）：
    // 宿主声明了 origin 时，Host 必须就是它的 host；否则必须是回环。
    // 这一步专门挡 DNS rebinding：evil.example 解析到 127.0.0.1 时 Host 是 evil.example，
    // 即使不带 Origin 或 Origin 与它自洽也进不来。
    const declaredHost = declared ? hostOf(declared) : null
    const hostOk = declaredHost
      ? host.toLowerCase() === declaredHost.toLowerCase()
      : LOOPBACK_HOST.test(host)
    if (!hostOk) return deny(res, 403, 'forbidden host')

    if (origin !== undefined) {
      if (origin === 'null') {
        // file:// 页面与 sandboxed iframe 都是 Origin: null；只有显式配置才放行，
        // 且拒绝明确标记为跨站的请求（sandboxed iframe 会带 cross-site）。
        if (cfg.allowFileOrigin !== true) return deny(res, 403, 'forbidden origin')
        if (String(headers['sec-fetch-site'] || '').toLowerCase() === 'cross-site') {
          return deny(res, 403, 'forbidden origin')
        }
      } else if (declared) {
        // 宿主声明了 origin：只认它，不接受「Origin 与 Host 自洽」这种可以由攻击者构造的组合。
        if (origin !== declared) return deny(res, 403, 'forbidden origin')
      } else {
        // 宿主没声明 origin（某些嵌入形态）：退回同源判断，且 Host 必须是回环。
        const proto = req.socket && req.socket.encrypted ? 'https' : 'http'
        if (!host || origin !== `${proto}://${host}` || !LOOPBACK_HOST.test(host)) {
          return deny(res, 403, 'forbidden origin')
        }
      }

      if (typeof res.setHeader === 'function') {
        res.setHeader('Access-Control-Allow-Origin', origin)
        res.setHeader('Vary', 'Origin')
      }
    }

    const method = String(req.method || 'GET').toUpperCase()
    if (method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS') {
      const type = String(headers['content-type'] || '').toLowerCase()
      // 没有 body 的 POST（取消、pick-dir 的空 JSON 体在客户端仍带 content-type）不必强求；
      // 有 body 就必须是 JSON，这样仅靠 text/plain 就能发起的跨站请求会被挡在解析之前。
      const hasBody = Number(headers['content-length'] || 0) > 0 || headers['transfer-encoding'] !== undefined
      if (hasBody && !type.startsWith('application/json')) {
        sendText(res, 415, 'content-type must be application/json')
        return false
      }
    }
    return true
  }

  const route = (kind, routePath, handler) => {
    ctx.effect(() => ctx.webServer.register({
      kind,
      path: routePath,
      handler: (req, res) => {
        if (!allowRequest(req, res)) return undefined
        return handler(req, res)
      }
    }))
  }

  const healthPayload = async () => {
    // Electron 的 execPath 不是 node.exe，探测时同样要按 node 跑
    const nodeEnv = /^node(\.exe)?$/i.test(path.basename(cfg.nodePath)) ? undefined : { ELECTRON_RUN_AS_NODE: '1' }
    const checks = {
      ffmpeg: await probe('ffmpeg', ['-version']),
      script: await probeFile(cfg.engineScript),
      ocr: await probeFile(cfg.ocrExe),
      node: await probe(cfg.nodePath, ['--version'], nodeEnv),
      models: cfg.modelsDir
        ? await probeFile(path.join(cfg.modelsDir, 'rec.rten'))
        : { ok: false, error: '未配置 modelsDir，也没有找到 TACK_OCR_MODELS' },
      replaysDir: await probeDir(settings.replaysDir)
    }
    // 面板的「浏览…」能不能用，取决于宿主挂的是 native 还是 browse
    try {
      const picker = ctx.get('directoryPicker')
      const capability = picker && typeof picker.capability === 'function' ? picker.capability() : null
      checks.directoryPicker = capability
        ? { ok: true, kind: capability.kind }
        : { ok: false, error: '宿主没有目录选择服务' }
    } catch (error) {
      checks.directoryPicker = { ok: false, error: String(error?.message ?? error) }
    }
    const ok = Object.values(checks).every((check) => check.ok)
    return {
      ok,
      plugin: 'auto-reel',
      version: VERSION,
      engine: 'node highlight.mjs --machine',
      settings: { ...settings },
      config: {
        replaysDir: cfg.replaysDir,
        outputDir: cfg.outputDir,
        scanFps: cfg.scanFps,
        chunkSize: cfg.chunkSize,
        pre: cfg.pre,
        post: cfg.post,
        sourcePath: cfg.sourcePath
      },
      checks
    }
  }

  // 诊断结果缓存 30s：/health 会起 ffmpeg/node 探测，未鉴权可被反复打，
  // 而它只是排障用的快照，没必要每次真跑。
  let healthCache = null
  let healthCacheAt = 0
  route('exact', '/autoreel/api/health', async (req, res) => {
    try {
      if (healthCache && Date.now() - healthCacheAt < 30000) {
        sendJson(res, 200, healthCache)
        return
      }
      const payload = await healthPayload()
      healthCache = payload
      healthCacheAt = Date.now()
      sendJson(res, 200, payload)
    } catch (error) {
      sendJson(res, 500, { ok: false, error: String(error?.message ?? error) })
    }
  })

  route('exact', '/autoreel/api/replays', async (req, res) => {
    try {
      // 面板改「回放目录」时先按新目录列，不必保存；给的必须是绝对路径
      const asked = new URL(req.url, 'http://localhost').searchParams.get('dir')
      if (asked !== null && !path.isAbsolute(asked)) {
        sendJson(res, 400, { error: '回放目录需要绝对路径', dir: asked, items: [] })
        return
      }
      const dir = asked ?? settings.replaysDir
      if (!existsSync(dir)) { sendJson(res, 400, { error: `回放目录不存在: ${dir}`, dir, items: [] }); return }
      const items = await listReplays(dir)
      sendJson(res, 200, { dir, items })
    } catch (error) {
      sendJson(res, 500, { error: String(error?.message ?? error) })
    }
  })

  // 面板读设置
  route('exact', '/autoreel/api/settings', async (req, res) => {
    if (req.method === 'GET') {
      sendJson(res, 200, { ok: true, settings: { ...settings }, defaults: { ...cfg }, file: SETTINGS_FILE })
      return
    }
    if (req.method !== 'POST') { sendText(res, 405, 'method not allowed'); return }
    try {
      const body = await readJsonBody(req)
      const patch = sanitizeSettings(body && typeof body === 'object' ? body : {})
      const next = validateSettings({
        replaysDir: patch.replaysDir !== undefined ? patch.replaysDir : settings.replaysDir,
        sourcePath: patch.sourcePath !== undefined ? patch.sourcePath : settings.sourcePath,
        outputDir: patch.outputDir !== undefined ? patch.outputDir : settings.outputDir,
        pre: patch.pre !== undefined ? patch.pre : settings.pre,
        post: patch.post !== undefined ? patch.post : settings.post,
        speedMode: patch.speedMode !== undefined ? patch.speedMode : settings.speedMode
      })
      saveStoredSettings(next)
      Object.assign(settings, next)
      sendJson(res, 200, { ok: true, settings: { ...settings } })
    } catch (error) {
      sendJson(res, 400, { ok: false, error: String(error?.message ?? error) })
    }
  })

  // 面板「浏览…」：调用 DSH 自己的目录选择服务（本机桌面会弹系统对话框）
  route('exact', '/autoreel/api/pick-dir', async (req, res) => {
    if (req.method !== 'POST') { sendText(res, 405, 'method not allowed'); return }
    const picker = ctx.get('directoryPicker')
    if (!picker || typeof picker.capability !== 'function') {
      sendJson(res, 400, { ok: false, error: '当前环境没有目录选择服务，请直接输入路径' })
      return
    }
    let capability
    try {
      capability = picker.capability()
    } catch (error) {
      sendJson(res, 500, { ok: false, error: String(error?.message ?? error) })
      return
    }
    if (!capability || capability.kind !== 'native' || typeof capability.pick !== 'function') {
      sendJson(res, 400, { ok: false, error: '当前环境不是本机桌面，无法弹出系统目录对话框，请直接输入路径' })
      return
    }
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 10 * 60 * 1000)
    if (typeof res.on === 'function') res.on('close', () => controller.abort())
    try {
      const picked = await capability.pick(controller.signal)
      sendJson(res, 200, { ok: true, path: picked ?? null })
    } catch (error) {
      sendJson(res, 500, { ok: false, error: String(error?.message ?? error) })
    } finally {
      clearTimeout(timer)
    }
  })

  // 面板「剪这条」：和工具走同一个 launch，只是没有会话作业，返回本地 run id 供轮询
  route('exact', '/autoreel/api/cut', async (req, res) => {
    if (req.method !== 'POST') { sendText(res, 405, 'method not allowed'); return }
    try {
      if (activeId) {
        const active = runs.get(activeId)
        throw new Error(`已有剪辑任务在跑（${activeId}：${active?.progress ?? '准备中'}），等它结束或先 job_kill。`)
      }
      const body = await readJsonBody(req)
      const asked = body && typeof body === 'object' ? body : {}
      // 面板里的「最新一条」必须按面板当前的目录解析，不能沿用已保存的 sourcePath
      const replayDir = pick(asked.replaysDir, settings.replaysDir)
      if (!path.isAbsolute(replayDir)) throw new Error('回放目录需要绝对路径')
      if (!existsSync(replayDir)) throw new Error(`回放目录不存在: ${replayDir}`)
      const askedSource = typeof asked.source === 'string' ? asked.source.trim() : ''
      const source = askedSource && askedSource !== 'latest'
        ? await resolveSource(askedSource)
        : (await latestReplay(replayDir)).path
      const pre = numberInRange(asked.pre, 0, 10, settings.pre)
      const post = numberInRange(asked.post, 0, 10, settings.post)
      const outputDir = pick(asked.outputDir, settings.outputDir)
      if (!path.isAbsolute(outputDir)) throw new Error('输出目录需要绝对路径')
      mkdirSync(outputDir, { recursive: true })
      const speedMode = asked.speedMode === 'fast' || asked.speedMode === 'standard' ? asked.speedMode : settings.speedMode
      const started = startRun({ source, localId: cfg.localId, roi: asked.roi, pre, post, outputDir, speedMode })
      sendJson(res, 202, { ok: true, id: started.id ?? started.rec.id, run: publicRun(started.rec, mediaBase(req)) })
    } catch (error) {
      const busy = /已有剪辑任务在跑/.test(String(error?.message ?? ''))
      sendJson(res, busy ? 409 : 400, { ok: false, error: String(error?.message ?? error) })
    }
  })

  route('exact', '/autoreel/api/runs/latest', (req, res) => {
    const rec = latestId ? runs.get(latestId) : null
    sendJson(res, 200, rec ? publicRun(rec, mediaBase(req)) : { id: null })
  })

  route('prefix', RUNS_ROUTE, (req, res) => {
    const suffix = routeSuffix(req.url, RUNS_ROUTE)
    if (suffix === null) { sendJson(res, 400, { error: 'bad url' }); return }
    const [rawId, action] = suffix.split('/')
    const rec = runs.get(rawId)
    if (!rec) { sendJson(res, 404, { error: 'job not found' }); return }
    if (action === 'cancel') {
      if (req.method !== 'POST') { sendText(res, 405, 'method not allowed'); return }
      // 面板会带一个空的 JSON 体；这里不读内容，直接排空，避免 keep-alive 连接残留
      if (typeof req.resume === 'function') req.resume()
      if (rec.status === 'running' && typeof rec.cancelRun === 'function') rec.cancelRun()
      sendJson(res, 200, { ok: true, run: publicRun(rec, mediaBase(req)) })
      return
    }
    sendJson(res, 200, publicRun(rec, mediaBase(req)))
  })

  route('exact', '/autoreel/api/library', async (req, res) => {
    try {
      const items = await buildLibrary(settings.outputDir, { ffprobe: 'ffprobe', ffmpeg: 'ffmpeg' })
      const base = mediaBase(req)
      // URL 由这里拼：lib/library.js 只认目录与文件名，不关心路由前缀
      const decorated = items.map((item) => {
        const pv = item.posterMtime || item.mtime
        return {
          ...item,
          mediaUrl: `${base}${MEDIA_PREFIX}${encodeURIComponent(item.stem)}/${encodeURIComponent(item.file)}`,
          posterUrl: item.posterFile
            ? `${MEDIA_PREFIX}${encodeURIComponent(item.stem)}/${encodeURIComponent(item.posterFile)}${Number.isFinite(pv) && pv > 0 ? `?v=${Math.trunc(pv)}` : ''}`
            : null
        }
      })
      sendJson(res, 200, {
        dir: settings.outputDir,
        items: decorated,
        summary: summarize(decorated),
        // 没有侧车的老成片杀数未知；前端显示「待分析」，不要当成 0 杀。
        // 手工变体（ACE 版/修正版）按设计就不带侧车，不该让整墙一直提示「待分析」。
        hasPartialData: decorated.some((i) => i.variant === '' && typeof i.kills !== 'number')
      })
    } catch (error) {
      sendJson(res, 500, { error: String(error?.message ?? error) })
    }
  })

  route('exact', '/autoreel/api/reveal', async (req, res) => {
    if (req.method !== 'POST') { sendText(res, 405, 'method not allowed'); return }
    try {
      const body = await readJsonBody(req)
      const stem = typeof body.stem === 'string' ? body.stem.trim() : ''
      const file = typeof body.file === 'string' && body.file.trim() ? path.basename(body.file.trim()) : REEL_NAME
      const runId = typeof body.id === 'string' ? body.id : ''
      const rec = runId ? runs.get(runId) : null
      // 有 run 记录时选中它的成片文件（explorer /select 会打开所在目录并选中）
      let target
      if (rec && rec.output) {
        target = rec.output
      } else {
        target = stem ? resolveWithin(settings.outputDir, stem, file) : path.resolve(settings.outputDir)
        if (!target) {
          sendJson(res, 403, { ok: false, error: 'forbidden' })
          return
        }
      }
      if (process.platform !== 'win32') {
        spawn('open', [target], { detached: true, stdio: 'ignore' }).unref()
        sendJson(res, 200, { ok: true, target, code: 0 })
        return
      }
      // explorer 的 /select 要求「/select,」和路径分开传：拼成一个参数时 Node 会把整串加引号，
      // explorer 解析不出来，就什么都不弹。这里等它退出，把 exit code 一起回给卡片。
      const result = await new Promise((resolve) => {
        let settled = false
        const finish = (value) => { if (!settled) { settled = true; resolve(value) } }
        const child = execFile('explorer.exe', ['/select,', target], { windowsHide: true }, (error, stdout, stderr) => {
          // explorer 成功打开时也常常返回 1，所以只有 spawn 层失败才算错
          const spawnFailed = error !== null && typeof error.code === 'string'
          finish({
            ok: !spawnFailed,
            code: typeof error?.code === 'number' ? error.code : 0,
            ...(spawnFailed ? { error: error.message } : {}),
            ...(String(stderr ?? '').trim() ? { stderr: String(stderr).trim() } : {})
          })
        })
        child.on('error', (error) => finish({ ok: false, code: -1, error: error.message }))
        child.on('spawn', () => setTimeout(() => finish({ ok: true, code: 0 }), 1200))
      })
      sendJson(res, 200, { ...result, target })
    } catch (error) {
      sendJson(res, 500, { ok: false, error: String(error?.message ?? error) })
    }
  })

  route('prefix', MEDIA_ROUTE, async (req, res) => {
    const rel = routeSuffix(req.url, MEDIA_ROUTE)
    if (rel === null) { sendText(res, 400, 'bad url'); return }
    // 面板发起的一次 run：输出目录可能还没保存，按 run 记录直接定位到它的成片
    const runMedia = /^run\/([^/]+)\/highlight_reel\.mp4$/.exec(rel)
    if (runMedia) {
      const rec = runs.get(runMedia[1])
      if (!rec || !rec.output) { sendText(res, 404, 'not found'); return }
      await serveFile(req, res, path.join(rec.outDir, REEL_NAME))
      return
    }
    const abs = resolveWithin(settings.outputDir, rel)
    if (!abs) { sendText(res, 403, 'forbidden'); return }
    // 成片是 .mp4，封面是 .jpg（引擎写的 / 作品库按需补的）；其它类型一律不放行
    const ext = path.extname(abs).toLowerCase()
    if (!MEDIA_EXT.has(ext)) { sendText(res, 403, 'forbidden'); return }
    await serveFile(req, res, abs)
  })
}
