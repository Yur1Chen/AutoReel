/**
 * scripts/test-events.mjs —— 事件重建的合成用例（不依赖录像与 OCR，CI 里直接跑）。
 *
 * 现有素材里没有出现「复活后再杀」，所以必须用构造数据验证判定规则。
 * 每个用例都是「输入行 → 期望的击杀事件」，改判定逻辑时这里是第一道闸。
 *
 * 用法：node scripts/test-events.mjs
 */
import {
  killEvents,
  mergeVariantEvents,
  normalizeKillText,
  localIdFromTexts,
  autoLocalId,
  cleanKillerText,
  matchSelfKillRow,
  dropUnmarkedHits,
  markerChannelUsable,
  highlightSegments
} from './lib/events.mjs'
import { roiFor } from './lib/roi.mjs'
import { psRound } from './lib/round.mjs'

const hit = (t, slot, text, score = 1.0) => ({ t: Number(t), slot, text, score: Number(score) })

// 生成一行在 [from, to] 内的命中（0.5s 步长，模拟 2fps）；twin 表示同时有两格显示同一条
function frames (text, from, to, slot = 0, { twin = false } = {}) {
  const rows = []
  for (let t = from; t <= to + 1e-9; t += 0.5) {
    rows.push(hit(t, slot, text))
    if (twin) rows.push(hit(t, slot + 1, text))
  }
  return rows
}

let failed = 0
function report (ok, label, expect, got) {
  if (!ok) failed++
  const tag = ok ? '[PASS]' : '[FAIL]'
  console.log(`${tag}  ${label.padEnd(34)} 期望 ${expect} 实得 ${got}`)
}

// ── killEvents：屏幕占位重建 ──────────────────────────────────────
const killCases = [
  { name: '单次击杀：一行停留 5s', hits: frames('A', 10, 14.5), expect: 1 },
  { name: 'OCR 漏帧 2.5s 空档：仍算一次', hits: [...frames('A', 7.5, 9), ...frames('A', 11.5, 12)], expect: 1 },
  { name: '跨回合重名：间隔 90s', hits: [...frames('A', 10, 14), ...frames('A', 104, 108)], expect: 2 },
  { name: '复活后再杀：首行过期 1.5s 后重现', hits: [...frames('A', 10, 14), ...frames('A', 15.5, 19.5)], expect: 2 },
  { name: '复活三连杀：三段各一次', hits: [...frames('A', 50, 54), ...frames('A', 58, 62), ...frames('A', 66, 70)], expect: 3 },
  { name: '同屏两条同名：slot0 与 slot1 各一条', hits: frames('A', 30, 34, 0, { twin: true }), expect: 2 },
  { name: '同屏两条 + 之后又一条：共三次', hits: [...frames('A', 30, 34, 0, { twin: true }), ...frames('A', 36, 40)], expect: 3 },
  { name: '两个不同受害者同一时刻', hits: [...frames('A', 40, 44, 0), ...frames('B', 40, 44, 1)], expect: 2 },
  { name: '上移不重复：条目数恒为 1', hits: frames('A', 80, 84), expect: 1 },
  { name: '无命中', hits: [], expect: 0 }
]
for (const c of killCases) {
  const got = killEvents(c.hits, { mergeGap: 3.0, maxAppearance: 6.0 })
  report(got.length === c.expect, c.name, c.expect, `${got.length}   t = ${got.map(e => e.t).join(',')}`)
}
console.log()

// ── normalizeKillText：前缀匹配 + OCR 容错 ─────────────────────────
const defId = '比奇堡恶霸鱼'
const matchCases = [
  { text: '比奇堡恶霸鱼艾斯卡诺', expect: '比奇堡恶霸鱼艾斯卡诺' },
  { text: '比奇堡恶霸鱼 being', expect: '比奇堡恶霸鱼being' },
  { text: 'IV 比奇堡恶霸鱼 being', expect: '比奇堡恶霸鱼being' },
  { text: 'G 比奇堡恶霸鱼原神转瓦偏运动', expect: '比奇堡恶霸鱼原神转瓦偏运动' },
  { text: '乐邦詹士9贤者', expect: '乐邦詹士贤者', id: '乐邦詹士' },
  { text: '奇堡恶霸鱼搞事早把爱玩机瞄', expect: '比奇堡恶霸鱼搞事早把爱玩机瞄' },
  { text: '乐邦詹士Mete0r4', expect: '乐邦詹士Mete0r4', id: '乐邦詹士' },
  { text: '原神转瓦偏运动比奇堡恶霸鱼', expect: null },
  { text: '总是泪萌萌艾斯卡诺', expect: null },
  // BUGS #1：本机在受害者位 —— 剥掉敌方拉丁 ID 后只剩本机 ID，必须判成「不是我的击杀」
  { text: 'ToneAim 乐邦詹士', expect: null, id: '乐邦詹士' },
  { text: 'ToneAim乐邦詹士', expect: null, id: '乐邦詹士' },
  { text: 'IV 乐邦詹士', expect: null, id: '乐邦詹士' },
  { text: 'G 乐邦詹士', expect: null, id: '乐邦詹士' },
  { text: '邦詹士', expect: null, id: '乐邦詹士' },
  { text: '乐邦詹士', expect: null, id: '乐邦詹士' }
]
for (const c of matchCases) {
  const got = normalizeKillText(c.text, c.id ?? defId)
  const ok = got === c.expect
  if (!ok) failed++
  console.log(`${ok ? '[PASS]' : '[FAIL]'}  ${c.text.padEnd(24)} → ${got === null ? '(不是本机击杀)' : got}`)
}
console.log()

// ── 行首金框：逐行否决（BUGS #1 治本 / TODO #1 撞名）────────────────
// 同一条文本，金框在行首才是本机的击杀；金框缺 → 敌方/队友在杀手位，一律否决。
const marked = (rows, marker) => rows.map(r => ({ ...r, marker }))
const markerCases = [
  { name: '金框在（3.8）→ 保留 1 次', hits: marked(frames('乐邦詹士香甜小蝶', 10, 12), 3.8), expect: 1 },
  { name: '敌方行（0.0）→ 否决', hits: marked(frames('乐邦詹士', 10, 12), 0.0), expect: 0 },
  { name: '淡入帧（0.232）→ 保留 1 次', hits: marked(frames('乐邦詹士香甜小蝶', 10, 12), 0.232), expect: 1 },
  { name: '缺 marker 字段 → 视作 0 → 否决', hits: frames('乐邦詹士香甜小蝶', 10, 12), expect: 0 },
  { name: '撞名：我杀同名人（3.8）→ 1 次', hits: marked(frames('乐邦詹士乐邦詹士', 10, 12), 3.8), expect: 1 },
  { name: '撞名：同名人杀我（0.0）→ 0 次', hits: marked(frames('乐邦詹士乐邦詹士', 10, 12), 0.0), expect: 0 },
  { name: '撞名：敌杀别人的名字以我开头（0.0）→ 0 次', hits: marked(frames('乐邦詹士香甜小蝶', 10, 12), 0.0), expect: 0 }
]
for (const c of markerCases) {
  const { kept, dropped } = dropUnmarkedHits(c.hits)
  const got = killEvents(kept, { mergeGap: 3.0, maxAppearance: 6.0 })
  report(got.length === c.expect, c.name, c.expect, `${got.length}（否决 ${dropped.length} 行）`)
}
const channelCases = [
  { name: '有行过 3.0 → 通道可用', scores: [0, 0.232, 3.7], expect: true },
  { name: '全 0（ROI 没框到金框）→ 不可用', scores: [0, 0, 0.232], expect: false },
  { name: '没有样本 → 不可用', scores: [], expect: false }
]
for (const c of channelCases) {
  const got = markerChannelUsable(c.scores)
  const ok = got === c.expect
  if (!ok) failed++
  console.log(`${ok ? '[PASS]' : '[FAIL]'}  ${c.name.padEnd(34)} 期望 ${c.expect} 实得 ${got}`)
}
console.log()

// ── mergeVariantEvents：同一次击杀的 OCR 变体 ─────────────────────
const variantCases = [
  {
    name: '同一击杀两种写法：差一个字母、相隔 0.5s',
    hits: [...frames('比奇堡恶霸鱼being', 103, 107), ...frames('比奇堡恶霸鱼Gbeing', 103.5, 104)],
    expect: 1
  },
  {
    name: '两个不同受害者同时出现（文本差异大）',
    hits: [...frames('比奇堡恶霸鱼艾斯卡诺', 40, 44), ...frames('比奇堡恶霸鱼搞事早把爱玩机瞄', 40.5, 44)],
    expect: 2
  },
  {
    name: '不同受害者名字相近（距离 2）不能误并',
    hits: [...frames('乐邦詹士雨滴小熊', 17, 21), ...frames('乐邦詹士心碎小熊', 17.5, 21)],
    expect: 2
  },
  {
    name: '同屏两条同名（文本相同）不受影响',
    hits: frames('比奇堡恶霸鱼being', 30, 34, 0, { twin: true }),
    expect: 2
  },
  // BUGS #5：一行在淡出时被读成带尾巴的变体（69.5→73.5 读作 country，74.0 闪一帧 countryA）。
  // 两个事件开始时间差 4.5s，靠 maxGap 合不上，必须按「窗口相接 + 短命」识别。
  {
    name: '淡出变体：一行 + 尾部闪一帧',
    hits: [...frames('乐邦詹士country', 69.5, 73.5), hit(74.0, 0, '乐邦詹士countryA')],
    expect: 1,
    expectT: 69.5
  },
  {
    name: '淡入变体：先闪一帧，再稳定停留',
    hits: [hit(69.5, 0, '乐邦詹士countryA'), ...frames('乐邦詹士country', 70, 74)],
    expect: 1,
    expectT: 69.5
  },
  {
    name: '紧邻的两次真击杀（都停留 4s）不合并',
    hits: [...frames('乐邦詹士country', 69.5, 73.5), ...frames('乐邦詹士countryA', 74, 78)],
    expect: 2
  }
]
for (const c of variantCases) {
  const ev = mergeVariantEvents(killEvents(c.hits), { maxGap: 1.5 })
  const ok = ev.length === c.expect && (c.expectT === undefined || ev[0]?.t === c.expectT)
  if (!ok) failed++
  console.log(`${ok ? '[PASS]' : '[FAIL]'}  ${c.name.padEnd(30)} 期望 ${c.expect} 实得 ${ev.length}   t = ${ev.map(e => e.t).join(',')}`)
}
console.log()

// ── localIdFromTexts：从行首黄框的文本推断本机 ID ──────────────────
const idCases = [
  { name: '三种不同受害者 → 取公共前缀', texts: ['乐邦詹士Mete0r4', '乐邦詹士困了又困', '乐邦詹士心碎小熊'], expect: '乐邦詹士' },
  { name: '带图标噪声也归一后取前缀', texts: ['比奇堡恶霸鱼being', 'IV 比奇堡恶霸鱼艾斯卡诺', 'm 比奇堡恶霸鱼搞事早把爱玩机瞄'], expect: '比奇堡恶霸鱼' },
  { name: '噪声一致时也要剥干净（平票取 cjk）', texts: ['IV 比奇堡恶霸鱼being', 'IV 比奇堡恶霸鱼艾斯卡诺', 'IV 比奇堡恶霸鱼搞事早把爱玩机瞄'], expect: '比奇堡恶霸鱼' },
  { name: '少数变体不该把 ID 截短（支持度 3/4）', texts: ['乐邦詹士Mete0r4', '乐邦詹士困了又困', '乐邦詹士雨滴小熊', '乐邦詹土贤者'], expect: '乐邦詹士' },
  { name: '某受害者占多数也不能并进 ID', texts: ['乐邦詹士雷鱼1', '乐邦詹士雷鱼2', '乐邦詹士小雨'], expect: '乐邦詹士' },
  { name: '3/4 同一受害者也不能并进 ID', texts: ['乐邦詹士雷鱼1', '乐邦詹士雷鱼2', '乐邦詹士雷鱼3', '乐邦詹士小雨'], expect: '乐邦詹士' },
  { name: '英文 ID + 同一中文受害者', texts: ['ToneAim贤者1', 'ToneAim贤者2'], expect: 'ToneAim' },
  { name: '两次同受害者（中文 ID）', texts: ['乐邦詹士贤者1', '乐邦詹士贤者2'], expect: '乐邦詹士' },
  { name: '同一行多个变体只算少数（10.13 形状）', texts: ['比奇堡恶霸鱼being', '比奇堡恶霸雷鱼6being', '比奇堡恶霸鱼5being', '比奇堡恶霸鱼艾斯卡诺', '比奇堡恶霸鱼总是泪萌萌', '比奇堡恶霸鱼搞事早把爱玩机瞄', '比奇堡恶霸鱼原神转瓦偏运动'], expect: '比奇堡恶霸鱼' },
  // BUGS #4：本机被杀那一行（`Ed1son 乐邦詹士`）剥掉敌方拉丁 ID 后正好等于本机 ID，
  // 旧规则「前缀不能等于任何支持者」会把 ID 砍成 `乐邦詹`，那一行随即变成一次假击杀。
  {
    name: '本机被杀行（裸 ID）不该截短 ID',
    texts: [
      'Ed1son 乐邦詹士',
      '乐邦詹士 country',
      '乐邦詹士 country A',
      '乐邦詹士 Ed1son',
      '乐邦詹士 HaWth0',
      'Ⅲ 乐邦詹士 HaWth0',
      '乐邦詹士破纪鹿',
      'V 乐邦詹士破纪鹿',
      '乐邦詹士暗黑龙战皇'
    ],
    expect: '乐邦詹士'
  },
  { name: '只有一个样本 → 不可信', texts: ['乐邦詹士Mete0r4'], expect: null },
  { name: '两条完全相同 → 不可信', texts: ['乐邦詹士Mete0r4', '乐邦詹士Mete0r4'], expect: null },
  { name: '受害者同名导致前缀吃进受害者 → 拒绝', texts: ['乐邦詹士abc', '乐邦詹士abc'], expect: null },
  { name: '混入两条误检也不影响推断', texts: ['乐邦詹士Mete0r4', '乐邦詹士困了又困', '乐邦詹士雨滴小熊', '别的不相干', '金色传说'], expect: '乐邦詹士' },
  { name: '纯英文 ID 杀英文对手 → 正常推断', texts: ['ToneAim PlayerOne', 'ToneAim Mete0r4', 'ToneAim Being'], expect: 'ToneAim' },
  { name: '纯英文 ID 杀中文对手 → 不被剥成受害者名', texts: ['ToneAim 乐邦詹士', 'ToneAim 香甜小蝶', 'ToneAim 贤者'], expect: 'ToneAim' }
]
for (const c of idCases) {
  const got = localIdFromTexts(c.texts)
  const ok = got === c.expect
  if (!ok) failed++
  console.log(`${ok ? '[PASS]' : '[FAIL]'}  ${c.name.padEnd(34)} 期望 ${c.expect ?? '(拒绝)'} 实得 ${got ?? '(拒绝)'}`)
}
console.log()

// ── autoLocalId：多帧重复只增加权重、不会把连续多杀并成一个窗口 ──────
{
  const rows = []
  for (let i = 0; i < 10; i++) rows.push({ t: 10 + i * 0.5, text: '乐邦詹士雷兹', path: `a${i}`, score: 1 })
  for (let i = 0; i < 10; i++) rows.push({ t: 11 + i * 0.5, text: '乐邦詹士贤者', path: `b${i}`, score: 1 })
  const got = autoLocalId(rows, () => 10)
  const ok = got === '乐邦詹士'
  if (!ok) failed++
  console.log(`${ok ? '[PASS]' : '[FAIL]'}  ${'三连杀（间隔 1s）仍能推 ID'.padEnd(30)} 期望 乐邦詹士 实得 ${got ?? '(拒绝)'}`)
  // 金框不可用的行不参与投票
  const got2 = autoLocalId(rows.map(r => ({ ...r, path: 'x' })), () => 0)
  const ok2 = got2 === null
  if (!ok2) failed++
  console.log(`${ok2 ? '[PASS]' : '[FAIL]'}  ${'金框不过阈值的行不投票'.padEnd(30)} 期望 (拒绝) 实得 ${got2 ?? '(拒绝)'}`)
}
console.log()

// ── highlightSegments：分段与前摇后摇 ─────────────────────────────
const ev = (t, text = 'x') => ({ t: Number(t), slot: 0, text, score: 1.0 })
const segCases = [
  { name: '相隔 4.5s 并成一段（前摇+后摇=5.0）', events: [ev(113.0), ev(117.5)], expectSegs: 1, gap: 5.0 },
  { name: '相隔 5.5s 分成两段且无重叠', events: [ev(113.0), ev(118.5)], expectSegs: 2, gap: 5.0 },
  { name: '相隔 4.0s 并成一段', events: [ev(100.0), ev(104.0)], expectSegs: 1, gap: 5.0 },
  { name: '相隔 9s 分成两段且无重叠', events: [ev(50.0), ev(59.0)], expectSegs: 2, gap: 5.0 },
  { name: '阈值 4.5 时 4.5s 间隔不合并（回归保护）', events: [ev(113.0), ev(117.5)], expectSegs: 2, gap: 4.5 },
  { name: '上限截断后仍保留最后一杀的后摇', events: [ev(109.5), ev(113.0), ev(117.5)], expectSegs: 1, gap: 5.0, expectEnd: 119.0 },
  { name: '开头不足前摇的击杀被丢弃', events: [ev(2.0), ev(40.0)], expectSegs: 1, gap: 5.0 }
]
for (const c of segCases) {
  const segs = highlightSegments(c.events, { pre: 3.5, post: 1.5, mergeGap: c.gap, maxDuration: 12.0 })
  let overlap = false
  for (let i = 0; i < segs.length - 1; i++) {
    if (segs[i].end > segs[i + 1].start + 1e-9) overlap = true
  }
  let ok = segs.length === c.expectSegs && !overlap
  if (ok && c.expectEnd !== undefined) ok = Math.abs(segs[segs.length - 1].end - c.expectEnd) < 1e-6
  if (!ok) failed++
  const endInfo = segs.length > 0 ? segs[segs.length - 1].end.toFixed(2) : '-'
  console.log(`${ok ? '[PASS]' : '[FAIL]'}  ${c.name.padEnd(30)} 段数 ${segs.length}（期望 ${c.expectSegs}） 重叠=${overlap} 末段终点=${endInfo}`)
}
console.log()

// ── psRound / ROI：PowerShell 取整语义（§11.3 的坑）──────────────────
const ratioCases = [
  { value: 172.5, digits: 0, expect: 172 }, // 1080p 的 slotY：PS 舍入到偶数
  { value: 133.5, digits: 0, expect: 134 },
  { value: 37.5, digits: 0, expect: 38 },
  { value: 187.5, digits: 0, expect: 188 },
  { value: 2.5, digits: 0, expect: 2 },
  { value: 3.5, digits: 0, expect: 4 },
  { value: 0.6944444, digits: 4, expect: 0.6944 }
]
for (const c of ratioCases) {
  const got = psRound(c.value, c.digits)
  const ok = Math.abs(got - c.expect) < 1e-12
  if (!ok) failed++
  console.log(`${ok ? '[PASS]' : '[FAIL]'}  psRound(${c.value}, ${c.digits}) = ${got}（期望 ${c.expect}）`)
}

// 与 README 记录的 ROI 对照表一致：1080p = x=1350 w=570 h=38 slots=94,134,172
const roiCases = [
  { w: 2560, h: 1440, expect: { x: 1800, w: 760, h: 50, slots: [125, 178, 230], profile: 'ref-1440p' } },
  { w: 1920, h: 1080, expect: { x: 1350, w: 570, h: 38, slots: [94, 134, 172], profile: 'scaled-1920x1080' } },
  { w: 3840, h: 2160, expect: { x: 2700, w: 1140, h: 75, slots: [188, 267, 345], profile: 'scaled-3840x2160' } },
  { w: 3440, h: 1440, expect: { x: 2680, w: 760, h: 50, slots: [125, 178, 230], profile: 'ref-1440p' } },
  { w: 1920, h: 1200, expect: { x: 1287, w: 633, h: 42, slots: [104, 148, 192], profile: 'scaled-1920x1200' } }
]
for (const c of roiCases) {
  const r = roiFor(c.w, c.h)
  const got = { x: r.x, w: r.w, h: r.h, slots: r.slots, profile: r.profile }
  const ok = JSON.stringify(got) === JSON.stringify(c.expect)
  if (!ok) failed++
  console.log(`${ok ? '[PASS]' : '[FAIL]'}  ROI ${c.w}x${c.h} → ${JSON.stringify(got)}${ok ? '' : `（期望 ${JSON.stringify(c.expect)}）`}`)
}
console.log()

// ── 结构化通道（v0.4.0：team / yellowBar / killer / victim）─────────
const structCases = [
  ['cleanKillerText 剥 6薛之谦', cleanKillerText('6薛之谦') === '薛之谦', '薛之谦', cleanKillerText('6薛之谦')],
  ['cleanKillerText 剥 PA醇情酒', cleanKillerText('PA醇情酒') === '醇情酒', '醇情酒', cleanKillerText('PA醇情酒')],
  ['cleanKillerText 剥 II芮娜', cleanKillerText('II芮娜') === '芮娜', '芮娜', cleanKillerText('II芮娜')],
  ['cleanKillerText 保留 ToneAim', cleanKillerText('ToneAim') === 'ToneAim', 'ToneAim', cleanKillerText('ToneAim')],
  ['cleanKillerText 保留 Ed1son', cleanKillerText('Ed1son') === 'Ed1son', 'Ed1son', cleanKillerText('Ed1son')],
  ['cleanKillerText 保留 A1B2', cleanKillerText('A1B2') === 'A1B2', 'A1B2', cleanKillerText('A1B2')]
]
for (const [label, ok, exp, got] of structCases) {
  if (!ok) failed++
  console.log(`${ok ? '[PASS]' : '[FAIL]'}  ${label.padEnd(34)} 期望 ${exp} 实得 ${got}`)
}

{
  // 结构化 autoLocalId：含敌方金发头像干扰行
  const sRows = [
    { t: 9.5, text: 'Ed1son 乐邦詹士', killer: 'Ed1son', victim: '乐邦詹士', team: 'enemy', yellowBar: false, path: 'e1' },
    { t: 10.0, text: 'Ed1son 乐邦詹士', killer: 'Ed1son', victim: '乐邦詹士', team: 'enemy', yellowBar: false, path: 'e2' },
    { t: 69.5, text: '乐邦詹士 country', killer: '乐邦詹士', victim: 'country', team: 'ally', yellowBar: true, path: 'a1' },
    { t: 70.0, text: '乐邦詹士 Ed1son', killer: '乐邦詹士', victim: 'Ed1son', team: 'ally', yellowBar: true, path: 'a2' },
    { t: 75.0, text: 'IV 乐邦詹士 破纪鹿', killer: 'IV 乐邦詹士', victim: '破纪鹿', team: 'ally', yellowBar: true, path: 'a3' }
  ]
  const id1 = autoLocalId(sRows, p => (p.startsWith('e') ? 28.8 : 4.0))
  report(id1 === '乐邦詹士', '结构化 autoLocalId 免疫金发头像', '乐邦詹士', id1)

  // 同受害者两次击杀仍推出正确 ID
  const dupVictimRows = [
    { t: 10, text: '乐邦詹士 贤者', killer: '乐邦詹士', victim: '贤者', team: 'ally', yellowBar: true, path: 'd1' },
    { t: 20, text: '乐邦詹士 贤者', killer: '乐邦詹士', victim: '贤者', team: 'ally', yellowBar: true, path: 'd2' }
  ]
  const id2 = autoLocalId(dupVictimRows, () => 0)
  report(id2 === '乐邦詹士', '结构化 autoLocalId 同受害者两次击杀', '乐邦詹士', id2)

  // 纯英文 ID 杀中文对手
  const enRows = [
    { t: 10, text: 'ToneAim 贤者', killer: 'ToneAim', victim: '贤者', team: 'ally', yellowBar: true, path: 'n1' },
    { t: 20, text: 'ToneAim 芮娜', killer: 'ToneAim', victim: '芮娜', team: 'ally', yellowBar: true, path: 'n2' }
  ]
  const id3 = autoLocalId(enRows, () => 0)
  report(id3 === 'ToneAim', '结构化 autoLocalId 英文 ID 杀中文对手', 'ToneAim', id3)

  // 撞名：敌杀我（marker 28.8）→ 拒；我杀同名人（ally + yellowBar）→ 留
  const mEnemy = matchSelfKillRow({ text: '乐邦詹士 乐邦詹士', killer: '乐邦詹士', victim: '乐邦詹士', team: 'enemy', yellowBar: false }, '乐邦詹士')
  const mAlly = matchSelfKillRow({ text: '乐邦詹士 乐邦詹士', killer: '乐邦詹士', victim: '乐邦詹士', team: 'ally', yellowBar: true }, '乐邦詹士')
  report(mEnemy === null, 'matchSelfKillRow 撞名敌杀我拒', 'null', mEnemy)
  report(mAlly?.victim === '乐邦詹士' && mAlly?.structured === true, 'matchSelfKillRow 撞名我杀同名人留', '乐邦詹士', mAlly?.victim ?? 'null')

  // 前缀撞名：localId='乐邦' 遇 killer='乐邦詹士' → 拒
  const mPrefix = matchSelfKillRow({ text: '乐邦詹士 香甜小蝶', killer: '乐邦詹士', victim: '香甜小蝶', team: 'ally', yellowBar: true }, '乐邦')
  report(mPrefix === null, 'matchSelfKillRow 前缀撞名拒', 'null', mPrefix)

  // yellowBar 下 6 字 ID 单字 OCR 误识容错
  const mTypo = matchSelfKillRow({ text: '比奇堡恶霸土 being', killer: '比奇堡恶霸土', victim: 'being', team: 'ally', yellowBar: true }, '比奇堡恶霸鱼')
  report(mTypo?.victim === 'being' && mTypo?.text === '比奇堡恶霸鱼being', 'matchSelfKillRow 黄边单字容错', '比奇堡恶霸鱼being', mTypo?.text ?? 'null')

  // 非结构化行回退旧逻辑
  const mFallback = matchSelfKillRow({ text: 'IV 比奇堡恶霸鱼 being' }, '比奇堡恶霸鱼')
  report(mFallback?.structured === false && mFallback?.victim === 'being', 'matchSelfKillRow 非结构化回退', 'being', mFallback?.victim ?? 'null')

  // 混合 ID：raw / clean 双轨计票保护真实混合 ID（如 S1小王 / DJ阿强），并合并随机杂字
  const mixedIdRows = [
    { t: 10, text: 'S1小王 贤者', killer: 'S1小王', victim: '贤者', team: 'ally', yellowBar: true, path: 'm1' },
    { t: 20, text: 'S1小王 芮娜', killer: 'S1小王', victim: '芮娜', team: 'ally', yellowBar: true, path: 'm2' }
  ]
  const idMixed1 = autoLocalId(mixedIdRows, () => 0)
  report(idMixed1 === 'S1小王', '结构化 autoLocalId 保留混合 ID S1小王', 'S1小王', idMixed1)

  const djRows = [
    { t: 10, text: 'DJ阿强 贤者', killer: 'DJ阿强', victim: '贤者', team: 'ally', yellowBar: true, path: 'j1' },
    { t: 20, text: 'DJ阿强 芮娜', killer: 'DJ阿强', victim: '芮娜', team: 'ally', yellowBar: true, path: 'j2' }
  ]
  const idMixed2 = autoLocalId(djRows, () => 0)
  report(idMixed2 === 'DJ阿强', '结构化 autoLocalId 保留混合 ID DJ阿强', 'DJ阿强', idMixed2)

  // 随机杂字前缀仍被 clean 轨道合并出更高支持度
  const junkRows = [
    { t: 10, text: '6薛之谦 贤者', killer: '6薛之谦', victim: '贤者', team: 'ally', yellowBar: true, path: 'x1' },
    { t: 20, text: '薛之谦 芮娜', killer: '薛之谦', victim: '芮娜', team: 'ally', yellowBar: true, path: 'x2' },
    { t: 30, text: 'PA薛之谦 雷兹', killer: 'PA薛之谦', victim: '雷兹', team: 'ally', yellowBar: true, path: 'x3' }
  ]
  const idJunk = autoLocalId(junkRows, () => 0)
  report(idJunk === '薛之谦', '结构化 autoLocalId 合并随机杂字前缀', '薛之谦', idJunk)

  // localId='S1小王' 遇 OCR 漏首字 '1小王' 仍命中
  const mMixedMiss = matchSelfKillRow({ text: '1小王 贤者', killer: '1小王', victim: '贤者', team: 'ally', yellowBar: true }, 'S1小王')
  report(mMixedMiss?.victim === '贤者' && mMixedMiss?.text === 'S1小王贤者', 'matchSelfKillRow 混合 ID 漏首字命中', 'S1小王贤者', mMixedMiss?.text ?? 'null')

  // dropUnmarkedHits 优先认 team='enemy' / yellowBar=true
  const { kept, dropped } = dropUnmarkedHits([
    { t: 1, text: 'a', team: 'enemy', marker: 28.8 },
    { t: 2, text: 'b', team: 'ally', yellowBar: true, marker: 0 }
  ])
  report(kept.length === 1 && dropped.length === 1 && kept[0].text === 'b', 'dropUnmarkedHits 结构化优先级', '1留1拒', `${kept.length}留${dropped.length}拒`)
}
console.log()

if (failed > 0) {
  console.log(`失败 ${failed} 项`)
  process.exit(1)
} else {
  console.log(`全部通过（事件 ${killCases.length} + 匹配 ${matchCases.length} + 金框 ${markerCases.length + channelCases.length} + 变体 ${variantCases.length} + ID 推断 ${idCases.length} + autoLocalId 2 + 分段 ${segCases.length} + 取整/ROI ${ratioCases.length + roiCases.length} + 结构化 ${structCases.length + 13}）`)
}

