/**
 * scripts/test-host.mjs —— 插件 Host 半里不需要起引擎的部分：设置接口与校验。
 *
 * 用一个假 ctx 调 apply()，把注册到的 HTTP 路由抓出来直接调 handler，
 * 这样设置读写、参数校验（0–10 秒、绝对路径、文件存在）都能在没有 DSH 的情况下验。
 * 引擎/ffmpeg 相关路径不在这里覆盖（--spawn 在 test-plugin.mjs）。
 *
 * 用法：node scripts/test-host.mjs
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

// SETTINGS_FILE 在模块加载时由 LOCALAPPDATA 决定，必须先改环境再 import
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'autoreel-host-test-'))
process.env.LOCALAPPDATA = sandbox

const { apply } = await import('../plugin/index.js')

const replaysDir = path.join(sandbox, 'replays')
const outputDir = path.join(sandbox, 'out')
fs.mkdirSync(replaysDir, { recursive: true })

const pickedDir = path.join(sandbox, 'picked')
fs.mkdirSync(pickedDir, { recursive: true })
const routes = []
const disposers = []
const ctx = {
  get (name) {
    if (name === 'directoryPicker') {
      return { capability: () => ({ kind: 'native', pick: async () => pickedDir }) }
    }
    return undefined
  },
  effect (fn) { const disposer = fn(); if (typeof disposer === 'function') disposers.push(disposer); return disposer },
  tools: { register () { return () => {} } },
  // 刻意不提供 getOrigin()：模拟「宿主没有声明 origin」的路径，此时只认回环 Host
  webServer: { register (route) { routes.push(route); return () => {} } },
  clientModules: { graph () { return { rev: 'test', entries: [] } } }
}

apply(ctx, { replaysDir, outputDir })

// 另起一个「宿主声明了 origin」的实例，用来验证 DNS rebinding 防线（P1-1）
const declaredRoutes = []
const declaredCtx = {
  get: ctx.get,
  effect: ctx.effect,
  tools: ctx.tools,
  clientModules: ctx.clientModules,
  webServer: {
    getOrigin: () => `http://${HOST}`,
    register (route) { declaredRoutes.push(route); return () => {} }
  }
}
apply(declaredCtx, { replaysDir, outputDir })

// allowFileOrigin=true 的实例：Origin: null 是否放行
const fileOriginRoutes = []
const fileOriginCtx = {
  get: ctx.get,
  effect: ctx.effect,
  tools: ctx.tools,
  clientModules: ctx.clientModules,
  webServer: { getOrigin: () => `http://${HOST}`, register (route) { fileOriginRoutes.push(route); return () => {} } }
}
apply(fileOriginCtx, { replaysDir, outputDir, allowFileOrigin: true })

const routeOf = (p) => routes.find((r) => r.path === p)
assert.ok(routeOf('/autoreel/api/settings'), 'settings 路由未注册')
assert.ok(routeOf('/autoreel/api/cut'), 'cut 路由未注册')

const HOST = '127.0.0.1:64040'

async function call (routePath, { method = 'GET', url = routePath, body, headers = {}, routeList = routes } = {}) {
  const route = routeList.find((r) => r.path === routePath)
  const payload = body === undefined ? null : Buffer.from(JSON.stringify(body), 'utf8')
  const req = {
    method,
    url,
    headers: {
      host: HOST,
      ...(payload ? { 'content-type': 'application/json', 'content-length': String(payload.length) } : {}),
      ...headers
    },
    async *[Symbol.asyncIterator] () {
      if (payload) yield payload
    }
  }
  const res = {
    status: 0,
    headers: null,
    extraHeaders: {},
    payload: '',
    setHeader (name, value) { this.extraHeaders[String(name).toLowerCase()] = value },
    writeHead (status, headers) { this.status = status; this.headers = headers },
    end (payload) { this.payload = payload || '' }
  }
  await route.handler(req, res)
  let json = null
  try { json = JSON.parse(res.payload) } catch { json = res.payload }
  return { status: res.status, json, headers: { ...res.headers, ...res.extraHeaders } }
}

// 1. 默认值来自配置
let res = await call('/autoreel/api/settings')
assert.equal(res.status, 200)
assert.equal(res.json.settings.replaysDir, replaysDir)
assert.equal(res.json.settings.outputDir, outputDir)
assert.equal(res.json.settings.pre, 3.5)
assert.equal(res.json.settings.post, 1.5)
assert.equal(res.json.settings.sourcePath, '')
console.log('[PASS] GET /api/settings 返回配置默认值')

// 2. 非法秒数被拒
res = await call('/autoreel/api/settings', { method: 'POST', body: { pre: 99 } })
assert.equal(res.status, 400)
assert.match(res.json.error, /0–10/)
console.log('[PASS] pre=99 被拒')

// 3a. 空回放目录被拒
res = await call('/autoreel/api/settings', { method: 'POST', body: { replaysDir: '' } })
assert.equal(res.status, 400)
assert.match(res.json.error, /不能为空/)
console.log('[PASS] 空回放目录被拒')

// 3b. 相对回放目录列表被拒
res = await call('/autoreel/api/replays', { url: '/autoreel/api/replays?dir=' + encodeURIComponent('relative') })
assert.equal(res.status, 400)
console.log('[PASS] 相对回放目录列表返回 400')

// 3. 相对输出目录被拒
res = await call('/autoreel/api/settings', { method: 'POST', body: { outputDir: 'relative/out' } })
assert.equal(res.status, 400)
assert.match(res.json.error, /绝对路径/)
console.log('[PASS] 相对输出目录被拒')

// 4. 不存在的回放被拒
res = await call('/autoreel/api/settings', { method: 'POST', body: { sourcePath: path.join(sandbox, 'nope.mp4') } })
assert.equal(res.status, 400)
assert.match(res.json.error, /不存在/)
console.log('[PASS] 不存在的回放被拒')

// 5. 合法保存写文件并生效
const nextOut = path.join(sandbox, 'out2')
res = await call('/autoreel/api/settings', {
  method: 'POST',
  body: { pre: 2.5, post: 1, outputDir: nextOut, sourcePath: '', replaysDir }
})
assert.equal(res.status, 200)
assert.equal(res.json.settings.pre, 2.5)
const settingsFile = path.join(sandbox, 'AutoReel', 'settings.json')
assert.ok(fs.existsSync(settingsFile), '设置文件没写出来')
const stored = JSON.parse(fs.readFileSync(settingsFile, 'utf8'))
assert.equal(stored.pre, 2.5)
assert.ok(fs.existsSync(nextOut), '输出目录没有创建')
console.log('[PASS] 合法设置保存到文件并创建输出目录')

// 6. 再次 GET 读回覆盖值
res = await call('/autoreel/api/settings')
assert.equal(res.json.settings.pre, 2.5)
assert.equal(res.json.settings.outputDir, nextOut)
console.log('[PASS] GET 读回保存后的值')

// 7. 回放列表拒绝不存在的目录
res = await call('/autoreel/api/replays', { url: '/autoreel/api/replays?dir=' + encodeURIComponent(path.join(sandbox, 'nope')) })
assert.equal(res.status, 400)
console.log('[PASS] 不存在的回放目录返回 400')

// 7b. 目录选择服务：返回选中的绝对路径
res = await call('/autoreel/api/pick-dir', { method: 'POST', body: {} })
assert.equal(res.status, 200)
assert.equal(res.json.path, pickedDir)
console.log('[PASS] /api/pick-dir 调用 directoryPicker 并返回路径')

// 8. cut：不存在的源在起引擎前就被拒
res = await call('/autoreel/api/cut', { method: 'POST', body: { source: path.join(sandbox, 'nope.mp4') } })
assert.equal(res.status, 400)
assert.match(res.json.error, /不存在/)
console.log('[PASS] cut 不存在的源返回 400')
// 9. 作品库：有侧车的成片带杀数/tier/封面 URL，没有侧车的老成片标成"待分析"
const wallOut = path.join(sandbox, 'wall-out')
const withSidecar = path.join(wallOut, '2026.11.21 - 23.24.02.04')
const withoutSidecar = path.join(wallOut, '2025.09.14 - 10.48.16.04')
fs.mkdirSync(withSidecar, { recursive: true })
fs.mkdirSync(withoutSidecar, { recursive: true })
// 空 .mp4 足以让 library 收进列表（ffprobe 失败只会让时长/分辨率留空，不丢条目）
fs.writeFileSync(path.join(withSidecar, 'highlight_reel.mp4'), Buffer.alloc(4096))
fs.writeFileSync(path.join(withSidecar, 'poster.jpg'), Buffer.from([0xff, 0xd8, 0xff, 0xd9]))
fs.writeFileSync(path.join(withSidecar, 'kills.json'), JSON.stringify({
  version: 1,
  localId: '乐邦詹士',
  pre: 3.5,
  post: 1.5,
  tier: 'ace',
  maxEngagement: 5,
  reel: { file: 'highlight_reel.mp4', duration: 25.5, sizeMb: 0, width: 2560, height: 1440, fps: 60 },
  kills: [
    { t: 7, timeInReel: 3.5, victim: '贤者', segment: 1, text: '乐邦詹士贤者' },
    { t: 9, timeInReel: 5.5, victim: '芮娜', segment: 1, text: '乐邦詹士芮娜' }
  ],
  segments: [{ index: 1, start: 3.5, end: 10.5, duration: 7, offsetInReel: 0, kills: 2, text: '乐邦詹士贤者' }]
}))
fs.writeFileSync(path.join(withoutSidecar, 'highlight_reel.mp4'), Buffer.alloc(0))

res = await call('/autoreel/api/settings', { method: 'POST', body: { outputDir: wallOut } })
assert.equal(res.status, 200)

res = await call('/autoreel/api/library')
assert.equal(res.status, 200)
assert.equal(res.json.items.length, 2, '作品库应列出两个成片')
const rich = res.json.items.find((i) => i.stem === '2026.11.21 - 23.24.02.04')
assert.ok(rich, '带侧车的成片没进列表')
assert.equal(rich.kills, 2)
assert.equal(rich.segments, 1)
assert.equal(rich.tierLabel, 'ACE · 5K+')
assert.equal(rich.duration, 25.5)
assert.deepEqual(rich.victims, ['贤者', '芮娜'])
assert.equal(rich.killEvents[0].timeInReel, 3.5)
assert.ok(rich.mediaUrl.includes('/autoreel/media/'), 'mediaUrl 不对')
assert.match(String(rich.posterUrl), /\/poster\.jpg\?v=\d+$/, 'posterUrl 应带版本查询参数')
const bare = res.json.items.find((i) => i.stem === '2025.09.14 - 10.48.16.04')
assert.equal(bare.kills, null, '没有侧车的成片不该编杀数')
assert.equal(res.json.summary.kills, 2)
assert.equal(res.json.summary.unanalyzed, 1)
assert.equal(res.json.hasPartialData, true)
console.log('[PASS] /api/library 带侧车数据、封面 URL 与汇总；无侧车的标为待分析')

// 9b. media 路由只放行视频与图片（它是 prefix 路由，url 要带完整路径）
res = await call('/autoreel/media', { url: '/autoreel/media/' + encodeURIComponent('2026.11.21 - 23.24.02.04') + '/secret.txt' })
assert.equal(res.status, 403)
console.log('[PASS] media 路由拒绝非媒体后缀')

// 9c. 空字符串 pre 被拒，不被静默转成 0
res = await call('/autoreel/api/settings', { method: 'POST', body: { pre: '' } })
assert.equal(res.status, 400)
console.log('[PASS] 空字符串 pre 返回 400')

// 9d. reveal 拒绝路径穿越
res = await call('/autoreel/api/reveal', { method: 'POST', body: { stem: '../../etc' } })
assert.equal(res.status, 403)
console.log('[PASS] /api/reveal 拒绝路径穿越')

// 9e. runs 畸形 URL 编码返回 400 而不崩溃
res = await call('/autoreel/api/runs', { url: '/autoreel/api/runs/%E0%A4%A' })
assert.equal(res.status, 400)
console.log('[PASS] /api/runs 畸形编码返回 400')

// 9f. 4K 视频分辨率标签正确标为 4K
const uhdDir = path.join(wallOut, '2026.11.22 - 12.00.00.00')
fs.mkdirSync(uhdDir, { recursive: true })
fs.writeFileSync(path.join(uhdDir, 'highlight_reel.mp4'), Buffer.alloc(4096))
fs.writeFileSync(path.join(uhdDir, 'poster.jpg'), Buffer.from([0xff, 0xd8, 0xff, 0xd9]))
fs.writeFileSync(path.join(uhdDir, 'kills.json'), JSON.stringify({
  version: 1, localId: 'ToneAim', pre: 3.5, post: 1.5, tier: 'ace', maxEngagement: 6,
  // sizeMb: 0 = 测试桩不校验体积，直接用侧车里的分辨率
  reel: { file: 'highlight_reel.mp4', duration: 15, sizeMb: 0, width: 3840, height: 2160, fps: 60 },
  kills: [], segments: []
}))
res = await call('/autoreel/api/library')
const uhd = res.json.items.find((i) => i.stem === '2026.11.22 - 12.00.00.00')
assert.equal(uhd.resolution, '4K')
console.log('[PASS] /api/library 正确识别 4K 分辨率')

// 9g. speedMode 保存与校验
res = await call('/autoreel/api/settings', { method: 'POST', body: { speedMode: 'fast' } })
assert.equal(res.status, 200)
assert.equal(res.json.settings.speedMode, 'fast')
res = await call('/autoreel/api/settings', { method: 'POST', body: { speedMode: 'turbo' } })
assert.equal(res.status, 400)
console.log('[PASS] speedMode 保存与非法值校验')

// 9h. 侧车与文件大小对不上（取消/崩溃留下的半成品）时不能照信侧车
const staleDir = path.join(wallOut, '2026.11.22 - 13.00.00.00')
fs.mkdirSync(staleDir, { recursive: true })
fs.writeFileSync(path.join(staleDir, 'highlight_reel.mp4'), Buffer.alloc(4096))
fs.writeFileSync(path.join(staleDir, 'poster.jpg'), Buffer.from([0xff, 0xd8, 0xff, 0xd9]))
fs.writeFileSync(path.join(staleDir, 'kills.json'), JSON.stringify({
  version: 1,
  localId: 'ToneAim',
  reel: { file: 'highlight_reel.mp4', duration: 15, sizeMb: 40, width: 3840, height: 2160, fps: 60 },
  kills: [],
  segments: []
}))
res = await call('/autoreel/api/library')
const stale = res.json.items.find((i) => i.stem === '2026.11.22 - 13.00.00.00')
assert.ok(stale, '侧车过期的成片仍应出现在作品库')
assert.notEqual(stale.resolution, '4K')
assert.equal(stale.kills, null, '侧车过期时杀数也不能照用')
assert.equal(stale.tier, null, '侧车过期时 tier 也不能照用')
console.log('[PASS] 侧车与文件大小对不上时元数据和杀数都不照信')

// 10. 路由来源校验：跨站 Origin 被拒，同源放行
res = await call('/autoreel/api/settings', { headers: { origin: 'https://evil.example' } })
assert.equal(res.status, 403)
res = await call('/autoreel/api/settings', { headers: { origin: `http://${HOST}` } })
assert.equal(res.status, 200)
assert.equal(res.headers['access-control-allow-origin'], `http://${HOST}`)
console.log('[PASS] 跨站 Origin 返回 403，同源放行并回填 ACAO')

// 11. 有 body 的非 JSON 请求被拒（挡掉能绕过 preflight 的跨站简单请求）
res = await call('/autoreel/api/settings', {
  method: 'POST',
  body: { pre: 99 },
  headers: { 'content-type': 'text/plain' }
})
assert.equal(res.status, 415)
console.log('[PASS] text/plain 的 POST 返回 415')

// 12. DNS rebinding：宿主声明了 origin 时，Origin/Host 自洽的 evil 域名也必须被拒
res = await call('/autoreel/api/settings', {
  routeList: declaredRoutes,
  headers: { origin: 'http://evil.example:53145', host: 'evil.example:53145' }
})
assert.equal(res.status, 403)
res = await call('/autoreel/api/settings', { routeList: declaredRoutes, headers: { origin: `http://${HOST}` } })
assert.equal(res.status, 200)
console.log('[PASS] 声明 origin 时拒绝 rebinding 形状、同源放行')

// 13. 没有声明 origin 时，非回环 Host 的「自洽 Origin」也要拒
res = await call('/autoreel/api/settings', {
  headers: { origin: 'http://evil.example:64040', host: 'evil.example:64040' }
})
assert.equal(res.status, 403)
console.log('[PASS] 未声明 origin 时非回环 Host 被拒')

// 14. allowFileOrigin：Origin: null 放行，但明确 cross-site 的 sandboxed iframe 拒掉
res = await call('/autoreel/api/settings', { routeList: fileOriginRoutes, headers: { origin: 'null' } })
assert.equal(res.status, 200)
res = await call('/autoreel/api/settings', {
  routeList: fileOriginRoutes,
  headers: { origin: 'null', 'sec-fetch-site': 'cross-site' }
})
assert.equal(res.status, 403)
console.log('[PASS] allowFileOrigin：null 放行、cross-site 拒绝')

// 15. 无 Origin 的 DNS rebinding（同源 GET）：Host 不合法也必须返回 403
res = await call('/autoreel/api/settings', {
  routeList: declaredRoutes,
  headers: { host: 'evil.example:53145' }
})
assert.equal(res.status, 403)
res = await call('/autoreel/api/settings', {
  headers: { host: 'evil.example:64040' }
})
assert.equal(res.status, 403)
res = await call('/autoreel/api/settings', {
  headers: { host: '' }
})
assert.equal(res.status, 403)
res = await call('/autoreel/api/settings', {
  routeList: fileOriginRoutes,
  headers: { origin: 'null', host: 'evil.example:53145' }
})
assert.equal(res.status, 403)
res = await call('/autoreel/api/settings', {
  headers: { host: '[::1]:64040' }
})
assert.equal(res.status, 200)
console.log('[PASS] Host 校验：无 Origin/空 Host/Origin:null 非法 Host 拒 403，IPv6 回环放行 200')

// 16. media 路由支持带 ?v= 查询参数的封面请求，并拒绝非媒体后缀
res = await call('/autoreel/media', {
  method: 'HEAD',
  url: '/autoreel/media/' + encodeURIComponent('2026.11.21 - 23.24.02.04') + '/poster.jpg?v=12345'
})
assert.equal(res.status, 200)
assert.equal(res.headers['Content-Type'], 'image/jpeg')
assert.equal(Number(res.headers['Content-Length']), 4)
res = await call('/autoreel/media', {
  method: 'HEAD',
  url: '/autoreel/media/' + encodeURIComponent('2026.11.21 - 23.24.02.04') + '/secret.txt?v=12345'
})
assert.equal(res.status, 403)
console.log('[PASS] media 路由带 ?v= 查询参数返回 200（含 Content-Type/Length），非媒体返回 403')

for (const dispose of disposers) dispose()
fs.rmSync(sandbox, { recursive: true, force: true })
console.log('全部通过')
