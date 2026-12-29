/**
 * 击杀事件重建 —— 纯函数，判定规则全在这里，可在 scripts/test-events.mjs 里用构造数据覆盖。
 *
 * killfeed 是一个队列：新击杀追加到下方，旧条目过期后整体上移，一行停留 4-5s。
 * 所以「按文本去重」是错的判定：贤者（奶妈）的复活、暮蝶的自我复活，会让同一个敌人
 * 在同一回合里被同一个人杀多次，文本完全一样（一回合理论上最多 7 杀）。
 *
 * 判定规则看「屏幕占位」：
 *   1. 对每条文本，把它的命中时间切成若干「连续出现的时段」，时段内部允许 ≤ MergeGap 的
 *      OCR 漏帧（实测单次停留内会出现 2.5s 空档）；
 *   2. 每个时段产出「该时段内同时在屏的最大条数」个事件 —— 同一时刻屏幕上有两格是同一条
 *      文本，就是实实在在的两次击杀；
 *   3. 单纯的整体上移不会改变条目数，因此不会被重复计。
 *
 * 这样：跨回合重名 / 复活后再杀（时段间隔大）→ 多次；同屏两条同名 → 两次；
 *       OCR 漏帧（时段内空档）→ 仍算一次。
 *
 * 语义对齐（§11.3）：.NET 的 `\p{IsCJKUnifiedIdeographs}` 就是 U+4E00–9FFF 这个块，
 * 所以这里用 /[\u4E00-\u9FFF]/ 而不是更宽的 \p{Unified_Ideograph}（后者含扩展区、
 * 会把部首/兼容汉字也当汉字留下）。字符串下标两边都是 UTF-16 code unit。
 */

import { psRound } from './round.mjs'

// 与 PowerShell 的 `[\s\p{P}]` 等价：Unicode 空白 + 标点
const NOISE = /[\s\p{P}]/gu
const LEADING_NON_CJK = /^[^\u4E00-\u9FFF]+/u
const CJK_START = /^[\u4E00-\u9FFF]/
const ASCII_BETWEEN_CJK = /(?<=[\u4E00-\u9FFF])[0-9A-Za-z](?=[\u4E00-\u9FFF])/gu
const KILLER_LEADING_JUNK = /^[0-9A-Za-z]{1,2}(?=[\u4E00-\u9FFF]{2,})/u

/**
 * 清洗结构化模式下的杀手名：只剥「1–2 个 ASCII 杂字 + ≥2 个汉字」的已知图标残留
 * （如 `6薛之谦`、`PA醇情酒`、`II芮娜`、`IV乐邦詹士`），不伤英文 ID（`ToneAim`、`Ed1son`）。
 */
export function cleanKillerText (killer, localId = '') {
  const s = String(killer ?? '').replace(NOISE, '')
  if (!s) return ''
  const id = String(localId ?? '').replace(NOISE, '')
  if (id && s.startsWith(id)) return s
  return s.replace(KILLER_LEADING_JUNK, '')
}

/**
 * 判断一行 OCR 结果是不是「本机击杀」。
 * 优先走结构化通道（team / yellowBar / killer / victim），彻底避免敌方金发头像与撞名误判；
 * 非结构化行回退至 normalizeKillText。
 *
 * @param {{text?:string,team?:string|null,yellowBar?:boolean,killer?:string|null,victim?:string|null}} row
 * @param {string} localId
 * @returns {{text:string,killer:string,victim:string,team:string|null,yellowBar:boolean,structured:boolean}|null}
 */
export function matchSelfKillRow (row, localId) {
  const id = String(localId ?? '').replace(NOISE, '')
  if (!id || !row) return null
  if (row.team === 'enemy') return null

  if (row.team === 'ally' && typeof row.killer === 'string' && typeof row.victim === 'string') {
    const rawK = String(row.killer).replace(NOISE, '')
    const cleanK = cleanKillerText(row.killer, id)
    const v = String(row.victim).replace(NOISE, '').replace(ASCII_BETWEEN_CJK, '')
    if ((!rawK && !cleanK) || !v) return null
    const matches = (k) => Boolean(k) && (
      k === id ||
      (id.length >= 3 && k === id.slice(1)) ||
      (row.yellowBar === true && id.length >= 4 && textDistance(k, id) <= 1)
    )
    if (!matches(rawK) && !matches(cleanK)) return null
    return {
      text: id + v,
      killer: id,
      victim: v,
      team: 'ally',
      yellowBar: Boolean(row.yellowBar),
      structured: true
    }
  }

  const norm = normalizeKillText(row.text, localId)
  if (!norm) return null
  return {
    text: norm,
    killer: id,
    victim: norm.slice(id.length),
    team: null,
    yellowBar: false,
    structured: false
  }
}

/** 行首金框的判定阈值（%）：与推断本机 ID 用的是同一个值。 */
export const SELF_MARKER_MIN = 3.0
/**
 * 逐行否决的阈值（%）。故意压到很低，只用来区分「有没有金框」：
 * 本素材 39 个真击杀行的最低值是淡入瞬间的 0.232，敌方行恒为 0.000，
 * 所以 0.1 既能挡住敌方行，又不会把淡入那一帧真击杀丢掉。
 */
export const SELF_MARKER_VETO = 0.1

/**
 * 判断一条 killfeed 文本是不是「本地玩家的击杀」，并返回可用于分组的归一化文本。
 *
 * killfeed 一行是「杀手名 + 被杀者名」连写，所以必须做前缀匹配：用包含匹配会把
 * 「敌人把我杀了」（<敌人名><我的ID>）也算成本地玩家的击杀（文档 §6 坑 2）。
 *
 * 但纯前缀匹配又会漏，实测两种 OCR 偏差：
 *   1. 开头的武器/头像图标被读成字母：`IV 比奇堡恶霸鱼 being`、`G 比奇堡恶霸鱼 ...`
 *   2. 首字漏识别：`奇堡恶霸鱼搞事早把爱玩机瞄`（本应是 `比奇堡恶霸鱼…`）
 * 因此先剥掉开头的非汉字噪声，再允许「本地 ID 去掉首字」作为前缀；命中后把漏掉的首字补回去，
 * 让两种写法归一到同一个分组键，避免同一条击杀被当成两条。
 *
 * @param {string} text
 * @param {string} localId
 * @returns {string|null} 归一化文本；不是本机击杀时返回 null
 */
export function normalizeKillText (text, localId) {
  const id = String(localId ?? '').replace(NOISE, '')
  if (!id) return null

  let key = String(text ?? '').replace(NOISE, '')
  if (CJK_START.test(id)) {
    // 只对中文 ID 剥前缀噪声；英文 ID 的正文本身就是字母，剥完就空了
    key = key.replace(LEADING_NON_CJK, '')
  }
  if (!key) return null

  // 夹在两个汉字之间的单个字母/数字是 OCR 噪声（武器图标、准星读数等）：
  // 实测 `乐邦詹士贤者` 会被读成 `乐邦詹士9贤者`，不归一会同一行变成两个文本、
  // 从而被当成两次击杀。英文受害者名（如 `Mete0r4`）不受影响，因为那里的字母两侧不是汉字。
  key = key.replace(ASCII_BETWEEN_CJK, '')
  if (!key) return null

  // 不变量：归一化后必须还剩下受害者。真击杀 = 本机 ID + 受害者，剥完至少还剩 1 个字符；
  // 剩下的正好只有本机 ID 时，本机是「被击杀方」——例如 `ToneAim 乐邦詹士`：
  // ToneAim 是敌方拉丁 ID，被上面那条「剥开头非汉字噪声」整段吃掉，剩 `乐邦詹士`，
  // 于是前缀匹配成立、受害者却是空的（BUGS #1）。这里直接判为不是本机的击杀。
  if (key.startsWith(id)) {
    if (key.length <= id.length) return null
    return key
  }

  if (id.length >= 3 && key.startsWith(id.slice(1))) {
    const restored = id.slice(0, 1) + key
    // 同理：补回首字后仍等于本机 ID，说明受害者段整个丢了（`邦詹士` → `乐邦詹士`）
    if (restored.length <= id.length) return null
    return restored
  }
  return null
}

/**
 * 「行首金框」这个信号在本素材里是否可用。
 *
 * 金框只出现在「本机在杀手位」的行上（敌方红框、队友青框都不命中这套颜色判据），
 * 但 ROI 没框住头像框、或 kfocr 是不支持 `--marker` 的旧构建时，所有分数都是 0——
 * 这时如果照着 0 去否决，会把整条素材的击杀全砍掉。所以先看有没有任何一行的分数
 * 过 `minScore`，没有就退回纯文本判定（并告警），别静默把成片剪空。
 *
 * @param {number[]} scores  行首淡黄占比（0-100），可以含 undefined/NaN
 * @param {{minScore?:number,minSamples?:number}} [options]
 */
export function markerChannelUsable (scores, { minScore = SELF_MARKER_MIN, minSamples = 1 } = {}) {
  let seen = 0
  for (const s of scores ?? []) {
    if (Number.isFinite(s) && s >= minScore) seen++
    if (seen >= minSamples) return true
  }
  return false
}

/**
 * 用行首金框逐行否决「本机击杀」候选（BUGS #1 的治本那一条）。
 *
 * 文本只能证明「本机 ID 出现在这一行的开头」，证明不了它就在杀手位：本机 ID 是别人名字的
 * 前缀、或敌方拉丁 ID 被当成图标噪声剥掉，都会让「敌人杀我」看起来像「我杀人」。
 * 金框是屏幕上的直接证据，所以这里按行再筛一遍；被否掉的原始行一并返回，方便打日志核对。
 *
 * @param {Array<{t:number,text:string,marker?:number}>} hits
 * @param {{minMarker?:number}} [options]
 * @returns {{kept:Array, dropped:Array}}
 */
export function dropUnmarkedHits (hits, { minMarker = SELF_MARKER_VETO } = {}) {
  const kept = []
  const dropped = []
  for (const h of hits ?? []) {
    if (h.team === 'enemy') dropped.push(h)
    else if (h.yellowBar === true || (h.marker ?? 0) >= minMarker) kept.push(h)
    else dropped.push(h)
  }
  return { kept, dropped }
}

/**
 * Levenshtein 编辑距离，用于识别同一击杀的 OCR 变体。
 * @param {string} a
 * @param {string} b
 */
export function textDistance (a, b) {
  const n = a.length
  const m = b.length
  if (n === 0) return m
  if (m === 0) return n
  let prev = new Array(m + 1)
  let cur = new Array(m + 1)
  for (let j = 0; j <= m; j++) prev[j] = j
  for (let i = 1; i <= n; i++) {
    cur[0] = i
    for (let j = 1; j <= m; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1
      cur[j] = Math.min(cur[j - 1] + 1, prev[j] + 1, prev[j - 1] + cost)
    }
    const tmp = prev; prev = cur; cur = tmp
  }
  return prev[m]
}

/**
 * 两个事件是不是「同一行在淡入/淡出时被读成了变体」。
 *
 * 判定只能用「屏幕占位」而不是开始时间：这行 69.5→73.5 读作 `乐邦詹士country`（9 帧），
 * 74.0 那一帧淡出时被读成 `乐邦詹士countryA`，两个事件开始时间差 4.5s，按 maxGap 永远合不上。
 * 但它们在屏幕上是先后相接的同一格：窗口不重叠、首尾只差 0.5s、且短的那个只闪了 1 帧。
 * 真击杀的那一行会停留 4–5s，所以「短命 + 紧邻 + 差一个字」只可能是同一行的 OCR 抖动。
 *
 * @param {{t:number,endT?:number}} a
 * @param {{t:number,endT?:number}} b
 * @param {{maxGap:number,maxDuration:number}} [options]
 */
function isFadeBlip (a, b, { maxGap = 1.0, maxDuration = 1.0 } = {}) {
  const aEnd = a.endT ?? a.t
  const bEnd = b.endT ?? b.t
  // 同时在屏 = 两格不同文本 = 两次不同的击杀，不能合
  if (Math.min(aEnd, bEnd) >= Math.max(a.t, b.t)) return false
  const gap = Math.max(b.t - aEnd, a.t - bEnd)
  if (gap > maxGap) return false
  return Math.min(aEnd - a.t, bEnd - b.t) <= maxDuration
}

/**
 * 合并「同一次击杀的不同 OCR 写法」。
 *
 * 武器/头像图标会被 OCR 成字母混进名字里（实测 `比奇堡恶霸鱼 being` 与
 * `比奇堡恶霸鱼 G being` 是同一条击杀），不合并就会把一次击杀算成两次。
 * 只合并「文本不同、时间相近、编辑距离很小」的事件；文本完全相同的不动，
 * 那是同屏两条真实击杀，由 killEvents 的占位计数负责。
 *
 * 「时间相近」有两种形态：并行出现（两个变体在同一时段被读到）和前后接力
 * （一行淡出时被读成带尾巴的变体，见 isFadeBlip）。后者是 BUGS #5。
 *
 * @param {Array<{t:number,text:string,endT?:number,hits?:number}>} events
 * @param {{maxGap?:number,maxDistance?:number,blipMaxGap?:number,blipMaxDuration?:number}} [options]
 */
export function mergeVariantEvents (events, {
  maxGap = 1.5,
  maxDistance = 1,
  blipMaxGap = 1.0,
  blipMaxDuration = 1.0
} = {}) {
  /** @type {Array<{t:number,text:string,endT?:number,hits?:number}>} */
  const kept = []
  for (const e of [...events].sort((x, y) => x.t - y.t)) {
    const twin = kept.find(k =>
      k.text !== e.text &&
      textDistance(k.text, e.text) <= maxDistance &&
      (Math.abs(k.t - e.t) <= maxGap ||
        isFadeBlip(k, e, { maxGap: blipMaxGap, maxDuration: blipMaxDuration }))
    )
    if (!twin) {
      kept.push(e)
      continue
    }
    // 合并进已有事件：窗口取并集，文本留下证据更多的那一支（平票保留先出现的）
    const keepTwinText = (twin.hits ?? 1) >= (e.hits ?? 1)
    twin.t = Math.min(twin.t, e.t)
    twin.endT = Math.max(twin.endT ?? twin.t, e.endT ?? e.t)
    twin.hits = (twin.hits ?? 1) + (e.hits ?? 1)
    if (!keepTwinText) {
      twin.text = e.text
      twin.slot = e.slot ?? twin.slot
      twin.score = e.score ?? twin.score
    }
  }
  return kept.sort((x, y) => x.t - y.t)
}

/** 最长公共前缀（按 UTF-16 code unit，与 PS 的字符串下标一致）。 */
export function commonPrefix (strings) {
  if (!strings || strings.length === 0) return ''
  let p = strings[0]
  for (const s of strings) {
    let i = 0
    while (i < p.length && i < s.length && p[i] === s[i]) i++
    p = p.slice(0, i)
    if (!p) break
  }
  return p
}

/**
 * 平票/接近平票时偏长前缀的容忍度：支持度 ≥ 最高支持度 × 该比例，才有资格和最长者比较。
 *
 * 取 0.75 的依据（2026.11.26 实测素材 `2026.10.13 - 19.52.39.02`）：
 * 同一条击杀行被 OCR 成 `比奇堡恶霸鱼being` / `比奇堡恶霸雷鱼6being` / `比奇堡恶霸鱼5being`，
 * 真正的前缀 `比奇堡恶霸鱼` 只被少数文本支持，而截短的 `比奇堡恶霸` 是全部。
 * 只看「支持度最高」会选中截短的那个，把 ID 少认一个字，进而把「雷鱼6being」当成受害者。
 */
export const ID_SUPPORT_RATIO = 0.75

/**
 * 同一条文本在素材里出现很多帧是常态（一行 killfeed 停留 4–5s、2fps 采到 8–10 次）。
 * 权重封顶到 2：既让「停留久的写法」压过只出现一帧的噪声变体，又不至于让一条行
 * 单凭帧数压过其它所有证据（这正是上一版按时间窗聚合想解决的问题，但按时间窗会把
 * 连续出现的多杀聚成一个窗口，见 P1-4）。
 */
const MAX_TEXT_WEIGHT = 2

/**
 * 判断某个候选前缀是不是「把受害者名吃进了 ID」。
 *
 * 支持者去掉前缀后应当剩下「受害者」。OCR 噪声尾巴的形态是「纯数字」或「1 个汉字 + 数字」
 * （`乐邦詹士雷鱼1/2/3` 的 `1/2/3`、`ToneAim贤者1/2` 的 `者1/者2`），而真实受害者名至少 2 个
 * 字符、且要么不含数字，要么长度 ≥3（`贤者`、`雷兹`、`Mete0r4`、`being`）。
 *
 * 至少要 2 条像样的余串：只有一个「受害者」的候选更可能是同一行被读成了不同写法。
 */
function looksLikeVictimTail (distinct, prefix) {
  const tails = []
  for (const s of distinct) {
    if (!s.startsWith(prefix)) continue
    const tail = s.slice(prefix.length)
    if (tail) tails.push(tail)
  }
  const victimLike = tails.filter(t => (t.length >= 2 && !/[0-9]/.test(t)) || t.length >= 3)
  return victimLike.length >= 2
}

function bestPrefixFor (distinct, weights, minSamples) {
  if (distinct.length < minSamples) return null
  /** @type {Map<string, number>} */
  const candidates = new Map()
  // 候选 = 所有两两公共前缀及其**所有前缀**：只取「公共前缀」本身会漏掉更短的干净 ID，
  // 例如 `ToneAim贤者1/2` 这一对只能生成 `ToneAim贤者`，而真正的 ID 是它的前缀 `ToneAim`。
  for (const a of distinct) {
    for (const b of distinct) {
      if (a === b) continue
      const p = commonPrefix([a, b])
      for (let len = 2; len <= p.length; len++) {
        const prefix = p.slice(0, len)
        if (!candidates.has(prefix)) candidates.set(prefix, -1)
      }
    }
  }
  for (const prefix of [...candidates.keys()]) {
    // 余串全是很短的尾巴 → 前缀吃进了受害者，不参与竞选（P1-2 / P1-3 的护栏）。
    if (!looksLikeVictimTail(distinct, prefix)) {
      candidates.delete(prefix)
      continue
    }
    // 支持者里「正好等于前缀」的裸行要单独看：它可能不是「把受害者吃进了 ID」，
    // 而是本机被杀那一行 —— 敌方拉丁 ID 在 normalizeKillText 里会被当图标噪声剥掉，
    // 剩下的正是本机 ID（BUGS #4：`Ed1son 乐邦詹士` → `乐邦詹士`）。
    // 只有这类裸行占了过半支持度时才算吃进受害者；否则只是几十条支持者里的一条，不该把 ID 截短。
    let support = 0
    let bareSupport = 0
    for (const s of distinct) {
      if (!s.startsWith(prefix)) continue
      const weight = weights.get(s) ?? 1
      support += weight
      if (s.length === prefix.length) bareSupport += weight
    }
    if (bareSupport * 2 >= support) {
      candidates.delete(prefix)
      continue
    }
    candidates.set(prefix, support)
  }
  if (candidates.size === 0) return null

  let maxSupport = 0
  for (const support of candidates.values()) if (support > maxSupport) maxSupport = support
  const need = Math.max(minSamples, Math.ceil(maxSupport * ID_SUPPORT_RATIO))

  // 在「支持度够接近最高」的候选里取最长的：变体只会让长前缀掉几个支持者，
  // 不该因此退回到更短、但被变体共同支持的截断前缀。
  let best = null
  let bestSupport = 0
  for (const [p, support] of candidates) {
    if (support < need) continue
    if (!best || p.length > best.length || (p.length === best.length && support > bestSupport)) {
      best = p
      bestSupport = support
    }
  }
  if (!best) return null
  return { id: best, support: bestSupport }
}

/**
 * 从「行首带黄框」的文本里推断本机 ID。纯函数，便于测试。
 *
 * 不用「全体候选的公共前缀」：只要混进一条误检（个别素材里会有黄值很高的非本机行），
 * 公共前缀就会被拉短到 1 个字符。改为「支持度最高的公共前缀」——两两取最长公共前缀，
 * 再用它去统计有多少候选支持，离群点自然被稀释掉。
 *
 * 支持度按「同一条文本出现次数，封顶 2」加权：停留久的行更可信，但不会一条压过所有。
 *
 * 同时兼容中/英文 ID：分别在「仅去空白标点（保留拉丁字母）」和「剥掉开头非汉字图标噪声」
 * 两套候选上算支持度，择优返回；支持度相同时优先保留未剥前缀的结果，避免英文 ID 杀中文对手时被剥空。
 *
 * @param {string[]} texts  允许重复（同一行多帧）
 * @param {{minSamples?:number}} [options]
 * @returns {string|null}
 */
export function localIdFromTexts (texts, { minSamples = 2 } = {}) {
  const list = texts ?? []
  /** @type {Map<string, number>} */
  const rawCounts = new Map()
  for (const t of list) {
    const s = String(t ?? '').replace(NOISE, '')
    if (!s) continue
    rawCounts.set(s, (rawCounts.get(s) ?? 0) + 1)
  }
  const rawDistinct = [...rawCounts.keys()]
  const rawWeights = new Map(rawDistinct.map(s => [s, Math.min(rawCounts.get(s), MAX_TEXT_WEIGHT)]))

  // cjk 侧剥掉开头的非汉字噪声，剥完相同的文本要合并权重
  /** @type {Map<string, number>} */
  const cjkWeights = new Map()
  for (const s of rawDistinct) {
    const cjk = s.replace(LEADING_NON_CJK, '')
    if (!cjk) continue
    cjkWeights.set(cjk, (cjkWeights.get(cjk) ?? 0) + (rawWeights.get(s) ?? 1))
  }
  const cjkDistinct = [...cjkWeights.keys()]

  const rawBest = bestPrefixFor(rawDistinct, rawWeights, minSamples)
  const cjkBest = bestPrefixFor(cjkDistinct, cjkWeights, minSamples)
  if (!rawBest) return cjkBest ? cjkBest.id : null
  if (!cjkBest) return rawBest.id
  if (cjkBest.support > rawBest.support) return cjkBest.id
  if (cjkBest.support < rawBest.support) return rawBest.id
  // 支持度打平：如果 raw 前缀正好是「cjk 前缀 + 前面的非汉字噪声」，说明噪声被所有样本
  // 一致地误读进了开头（例如同一个武器图标每次都被读成 `IV`），取 cjk 才拿得到干净 ID。
  // 英文 ID（`ToneAim`）不会被这条误伤：它要求 raw 前缀以「非汉字噪声 + cjk 前缀」结尾，
  // 而英文 ID 的 cjk 一侧剥出的是受害者名，长度与支持度都对不上。
  if (rawBest.id !== cjkBest.id &&
      rawBest.id.endsWith(cjkBest.id) &&
      rawBest.id.length > cjkBest.id.length &&
      !/[\u4E00-\u9FFF]/.test(rawBest.id.slice(0, rawBest.id.length - cjkBest.id.length))) {
    return cjkBest.id
  }
  return rawBest.id
}

/**
 * 收集「行首黄框 / 结构化我方本机黄边」的行，再推断本机 ID；样本不足或前缀不可信时返回 null。
 *
 * @param {Array<{text:string,path:string,team?:string|null,yellowBar?:boolean,killer?:string|null,victim?:string|null}>} rows
 * @param {(path:string)=>number} markerOf  行首淡黄占比（0-100）
 * @param {{minScore?:number,minSamples?:number}} [options]
 */
export function autoLocalId (rows, markerOf, { minScore = 3.0, minSamples = 2 } = {}) {
  // 1. 优先走结构化直投：raw / clean 双轨计票，既合并随机 ASCII 杂字，
  //    又保全所有帧一致出现的真实混合 ID（如 `S1小王`、`DJ阿强`）。
  const pickBestKiller = (pairMap) => {
    /** @type {Map<string, number>} */
    const supportMap = new Map()
    for (const [k, vm] of pairMap) {
      let sup = 0
      for (const cnt of vm.values()) sup += Math.min(cnt, MAX_TEXT_WEIGHT)
      supportMap.set(k, sup)
    }
    // 合并「首字漏识」的短 killer 到高票完整 killer（如 `奇堡恶霸鱼` → `比奇堡恶霸鱼`）
    for (const shortK of [...supportMap.keys()]) {
      if (shortK.length < 2) continue
      const fullK = [...supportMap.keys()].find(
        cand => cand !== shortK && cand.length >= 3 && shortK === cand.slice(1) && (supportMap.get(cand) ?? 0) >= (supportMap.get(shortK) ?? 0)
      )
      if (fullK) {
        supportMap.set(fullK, (supportMap.get(fullK) ?? 0) + (supportMap.get(shortK) ?? 0))
        supportMap.delete(shortK)
      }
    }
    let maxSupport = 0
    for (const sup of supportMap.values()) if (sup > maxSupport) maxSupport = sup
    if (maxSupport < minSamples) return null
    const need = Math.max(minSamples, Math.ceil(maxSupport * ID_SUPPORT_RATIO))
    let best = null
    let bestSupport = 0
    for (const [k, sup] of supportMap) {
      if (sup < need) continue
      if (!best || k.length > best.length || (k.length === best.length && sup > bestSupport)) {
        best = k
        bestSupport = sup
      }
    }
    return best ? { id: best, support: bestSupport } : null
  }

  /** @type {Map<string, Map<string, number>>} */
  const rawPairs = new Map()
  /** @type {Map<string, Map<string, number>>} */
  const cleanPairs = new Map()
  for (const r of rows ?? []) {
    if (r.team !== 'ally' || !r.killer || !r.victim) continue
    const marked = r.yellowBar === true || (r.path && markerOf(r.path) >= minScore)
    if (!marked) continue
    const rawK = String(r.killer).replace(NOISE, '')
    const cleanK = cleanKillerText(r.killer)
    const v = String(r.victim).replace(NOISE, '').replace(ASCII_BETWEEN_CJK, '')
    if (!v) continue
    if (rawK) {
      let vm = rawPairs.get(rawK)
      if (!vm) { vm = new Map(); rawPairs.set(rawK, vm) }
      vm.set(v, (vm.get(v) ?? 0) + 1)
    }
    if (cleanK) {
      let vm = cleanPairs.get(cleanK)
      if (!vm) { vm = new Map(); cleanPairs.set(cleanK, vm) }
      vm.set(v, (vm.get(v) ?? 0) + 1)
    }
  }
  const rawBest = rawPairs.size > 0 ? pickBestKiller(rawPairs) : null
  const cleanBest = cleanPairs.size > 0 ? pickBestKiller(cleanPairs) : null
  if (rawBest || cleanBest) {
    if (!rawBest) return cleanBest.id
    if (!cleanBest) return rawBest.id
    return cleanBest.support > rawBest.support ? cleanBest.id : rawBest.id
  }

  // 2. 回退：原有文本公共前缀推断（显式排除已判定为 enemy 的行）
  const texts = []
  for (const r of rows ?? []) {
    if (!r.text || !r.path || r.team === 'enemy') continue
    if (r.yellowBar !== true && markerOf(r.path) < minScore) continue
    texts.push(r.text)
  }
  return localIdFromTexts(texts, { minSamples })
}

/**
 * 由击杀事件生成切片区间。
 *
 * 前摇 Pre / 后摇 Post，间隔小于 MergeGap 的连续击杀并成一段交战。
 * 关键约束：段与段之间不允许重叠——两次击杀相隔 4.5–5.0s 时，后者前摇会早于前者后摇，
 * 不钳制就会把同一帧剪进两个切片、成片里同一段画面出现两次（实测 2025.09.21 素材：
 * 113.0 与 117.5 两次击杀，后摇到 114.5、前摇从 114.0 开始，重叠 0.5s）。
 *
 * @param {Array<{t:number,text:string}>} events
 * @param {{pre?:number,post?:number,mergeGap?:number,maxDuration?:number,minStart?:number}} [options]
 */
export function highlightSegments (events, {
  pre = 3.5,
  post = 1.5,
  mergeGap = 4.5,
  maxDuration = 12.0,
  minStart = 0
} = {}) {
  const segs = []
  for (const e of [...events].sort((x, y) => x.t - y.t)) {
    if (e.t < pre + 1) continue // 录像开头没有足够前摇，剪不出完整一段
    const last = segs[segs.length - 1]
    if (last && (e.t - last.lastT) < mergeGap) {
      last.end = Math.min(e.t + post, last.start + maxDuration)
      last.lastT = e.t
      last.text += ` + ${e.text}`
      continue
    }
    segs.push({
      start: Math.max(minStart, e.t - pre),
      end: e.t + post,
      lastT: e.t,
      text: e.text
    })
  }
  // maxDuration 只用来抑制「一路并下去」的无限增长，不能把最后一杀的后摇也吃掉
  for (const sg of segs) {
    if (sg.end < sg.lastT + post) sg.end = sg.lastT + post
  }
  // 钳掉段间重叠（后一段的起点是硬边界，优先于上一段的延长）
  for (let i = 0; i < segs.length - 1; i++) {
    if (segs[i].end - segs[i + 1].start > 1e-9) segs[i].end = segs[i + 1].start
  }
  return segs
}

/**
 * 把 OCR 命中（每帧每条击杀栏的文本）重建成击杀事件。
 *
 * 事件除 `t` 之外还带 `endT`（该段最后一次出现的时刻）与 `hits`（段内被读到的帧数）：
 * `mergeVariantEvents` 靠这两个字段区分「同一行淡出时被读成变体」和「真的第二次击杀」。
 *
 * @param {Array<{t:number,slot:number,text:string,score:number}>} hits
 * @param {{mergeGap?:number,maxAppearance?:number}} [options]
 */
export function killEvents (hits, { mergeGap = 3.0, maxAppearance = 6.0 } = {}) {
  const events = []
  if (!hits || hits.length === 0) return events

  /** @type {Map<string, Array<{t:number,slot:number,text:string,score:number}>>} */
  const groups = new Map()
  for (const h of hits) {
    if (!groups.has(h.text)) groups.set(h.text, [])
    groups.get(h.text).push(h)
  }

  for (const [text, group] of groups) {
    const perFrame = new Map() // t -> 该帧同时在屏的条数
    const slotAt = new Map() // t -> 槽位
    const scoreAt = new Map() // t -> 最高分

    for (const h of group) {
      perFrame.set(h.t, (perFrame.get(h.t) ?? 0) + 1)
      if (!slotAt.has(h.t)) slotAt.set(h.t, h.slot)
      scoreAt.set(h.t, Math.max(scoreAt.get(h.t) ?? 0.0, h.score))
    }

    const times = [...perFrame.keys()].sort((a, b) => a - b)
    let start = times[0]
    let maxCount = perFrame.get(times[0])
    let prev = times[0]
    let frames = 1 // 本段内被读到的帧数（淡出时只闪一帧的那种 blip 靠它识别）

    for (let i = 1; i <= times.length; i++) {
      const t = i < times.length ? times[i] : null
      // 三种情况都要断开：
      //   间隔过大（跨回合 / 复活后再杀 / 屏幕清空）→ 新的一次出现；
      //   单次出现持续超过 maxAppearance → 一行不可能停留这么久，必然是两次出现首尾相接
      //   （例如第一行过期后 1.5s 又出现同样一行：间隔只有 1.5s，但总时长 9s）。
      const close = t === null || (t - prev) > mergeGap || (t - start) > maxAppearance

      if (close) {
        for (let k = 0; k < maxCount; k++) {
          events.push({
            t: psRound(start, 2),
            endT: psRound(prev, 2),
            hits: frames,
            slot: slotAt.get(start),
            text,
            score: scoreAt.get(start)
          })
        }
        if (t !== null) {
          start = t
          maxCount = perFrame.get(t)
          frames = 1
        }
      } else {
        frames++
        if (perFrame.get(t) > maxCount) maxCount = perFrame.get(t)
      }
      if (t !== null) prev = t
    }
  }

  return events.sort((a, b) => a.t - b.t)
}
