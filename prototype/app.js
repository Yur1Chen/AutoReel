/* 海报墙原型 —— 纯 vanilla JS，无框架、无 CDN。数据来自 data.js（由 scripts/build-wall-prototype.mjs 生成）。 */
(function () {
  'use strict'

  const DATA = window.__WALL_DATA__ || { reels: [], totals: {} }
  const FAV_KEY = 'autoreel.wall.favs'

  const ICON = {
    play: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M7 4.5v15l13-7.5z" fill="currentColor" stroke="none"/></svg>',
    star: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"><path d="m12 3.6 2.6 5.6 6 .8-4.4 4.2 1.1 6-5.3-3-5.3 3 1.1-6L3.4 10l6-.8z"/></svg>',
    expand: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><path d="M9 4H4v5M15 4h5v5M9 20H4v-5M15 20h5v-5"/></svg>',
    compress: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><path d="M4 9h5V4M20 9h-5V4M4 15h5v5M20 15h-5v5"/></svg>',
    poster: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="5" y="3" width="14" height="18" rx="2.5"/><path d="M5 15.5 9.5 11l4 4 2-2 3.5 3.5"/><circle cx="9" cy="7.5" r="1.2" fill="currentColor" stroke="none"/></svg>',
    thumb: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="5.5" width="18" height="13" rx="2.5"/><path d="M3 14.5 8 10l4 4 2.5-2.5L21 16.5"/><circle cx="8" cy="9" r="1.1" fill="currentColor" stroke="none"/></svg>',
    sort: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round"><path d="M7 4v16m0 0-3-3m3 3 3-3M17 20V4m0 0-3 3m3-3 3 3"/></svg>',
    close: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M6 6l12 12M18 6 6 18"/></svg>'
  }

  const $ = (id) => document.getElementById(id)
  const body = document.body
  const state = {
    wide: true,
    view: 'poster',
    filter: 'all',
    query: '',
    sort: 'new', // new | long | kills
    favs: loadFavs(),
    activeId: null
  }

  // 支持用地址栏快速切形态，方便截图/对比：index.html#compact、#thumb
  for (const flag of String(location.hash || '').replace(/^#/, '').split(',')) {
    if (flag === 'compact') state.wide = false
    if (flag === 'thumb') state.view = 'thumb'
    if (flag.startsWith('open=')) state.autoOpen = flag.slice(5)
  }

  function loadFavs () {
    try {
      const raw = localStorage.getItem(FAV_KEY)
      return new Set(raw ? JSON.parse(raw) : [])
    } catch {
      return new Set()
    }
  }

  function saveFavs () {
    try { localStorage.setItem(FAV_KEY, JSON.stringify([...state.favs])) } catch {}
  }

  // ── 小工具 ─────────────────────────────────────────────────────
  const fmtDur = (sec) => {
    const s = Math.max(0, Number(sec) || 0)
    return `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`
  }
  const fmtDurLong = (sec) => `${(Number(sec) || 0).toFixed(1)}s`
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))

  /** 设计稿的 tier 需要「单场交战击杀数」；拿不到就降级成「N 杀」。 */
  function badgeOf (reel) {
    if (reel.tier === 'ace') return { text: 'ACE · 5K+', cls: 'ace' }
    if (reel.tier === '4k') return { text: '4K', cls: 'ace' }
    if (reel.kills === null || reel.kills === undefined) return { text: '待分析', cls: 'unknown' }
    return { text: `${reel.kills} 杀`, cls: '' }
  }

  /**
   * 从素材名 `2026.11.21 - 23.24.02.04` 里取出可读的「11月21日 23:24」。
   * 我们拿不到地图/特工名，所以标题不编造，只把已有信息排得好看点。
   */
  function prettyTitle (stem) {
    const m = /(\d{4})\.(\d{2})\.(\d{2})\s*-\s*(\d{2})\.(\d{2})/.exec(String(stem ?? ''))
    if (!m) return String(stem ?? '')
    return `${Number(m[2])}月${Number(m[3])}日 ${m[4]}:${m[5]}`
  }

  const FILTERS = [
    { key: 'all', label: '全部', test: () => true },
    { key: '5k', label: '5 杀+', test: (r) => (r.kills ?? 0) >= 5 },
    { key: '4k', label: '4 杀', test: (r) => r.kills === 4 },
    { key: 'low', label: '≤3 杀', test: (r) => r.kills !== null && r.kills !== undefined && r.kills <= 3 },
    { key: 'fav', label: '收藏', test: (r) => state.favs.has(r.id) }
  ]

  const SORTS = {
    new: { label: '最新', fn: (a, b) => b.mtime - a.mtime },
    long: { label: '最长', fn: (a, b) => b.duration - a.duration },
    kills: { label: '杀数', fn: (a, b) => (b.kills ?? -1) - (a.kills ?? -1) }
  }

  function visibleReels () {
    const active = FILTERS.find((f) => f.key === state.filter) ?? FILTERS[0]
    const q = state.query.trim().toLowerCase()
    return DATA.reels
      .filter((r) => active.test(r))
      .filter((r) => !q || `${r.stem} ${r.createdAt} ${r.variant} ${r.localId ?? ''}`.toLowerCase().includes(q))
      .sort(SORTS[state.sort].fn)
  }

  // ── 渲染 ───────────────────────────────────────────────────────
  function renderChrome () {
    body.dataset.wide = state.wide ? '1' : '0'
    body.dataset.view = state.view
    for (const id of ['expandBtn', 'expandBtn2']) {
      const btn = $(id)
      btn.innerHTML = state.wide ? ICON.compress : ICON.expand
      btn.dataset.on = state.wide ? '1' : '0'
    }
    $('statReels').textContent = DATA.reels.length
    $('statKills').textContent = `${DATA.totals.kills ?? 0}${DATA.reels.some((r) => r.kills === null || r.kills === undefined) ? '+' : ''}`
    $('sortBtn').innerHTML = `${ICON.sort}<span>${SORTS[state.sort].label}</span>`
    $('viewPoster').innerHTML = `${ICON.poster}<span>海报</span>`
    $('viewThumb').innerHTML = `${ICON.thumb}<span>缩略图</span>`
    $('viewPoster').setAttribute('aria-pressed', String(state.view === 'poster'))
    $('viewThumb').setAttribute('aria-pressed', String(state.view === 'thumb'))
    $('tClose').innerHTML = ICON.close
  }

  function renderPills () {
    const pills = $('pills')
    pills.innerHTML = FILTERS.map((f) => {
      const count = DATA.reels.filter((r) => f.test(r)).length
      return `<button class="pill" type="button" data-filter="${f.key}" aria-pressed="${state.filter === f.key}">
        ${f.label}<span class="count mono">${count}</span>
      </button>`
    }).join('')
  }

  function renderHero () {
    const list = visibleReels()
    const reel = list[0] ?? DATA.reels[0]
    const hero = $('hero')
    if (!reel) { hero.innerHTML = ''; return }
    const badge = badgeOf(reel)
    hero.innerHTML = `
      <img class="hero-media" src="${esc(reel.poster)}" alt="${esc(reel.stem)}" />
      <div class="hero-body">
        <div>
          <div class="hero-chips">
            <span class="chip coral mono">${esc(badge.text)}</span>
            <span class="chip mono">${esc(reel.resolution)} · ${esc(reel.fps)}fps</span>
            <span class="chip mono">${esc(reel.duration.toFixed(2))}s</span>
            ${reel.variant ? `<span class="chip ghost mono">${esc(reel.variant)}</span>` : ''}
          </div>
          <h1>${esc(prettyTitle(reel.stem))}<small>· ${reel.variant ? esc(reel.variant) : '最新一部'}</small></h1>
          <div class="hero-meta mono">
            <span>${esc(reel.stem)}</span><span class="dot"></span>
            <span>${esc(reel.sizeMb)} MB</span>
            ${reel.localId ? `<span class="dot"></span><span>${esc(reel.localId)}</span>` : ''}
          </div>
        </div>
        <div class="hero-actions">
          <button class="btn btn-primary" type="button" data-open="${esc(reel.id)}">${ICON.play}<span>播放</span></button>
          <button class="btn btn-ghost" type="button" data-retune="${esc(reel.id)}">重新调参</button>
        </div>
      </div>`
  }

  function cardHtml (reel) {
    const badge = badgeOf(reel)
    const fav = state.favs.has(reel.id)
    const metaBits = [
      `${reel.duration.toFixed(1)}s`,
      `${reel.sizeMb} MB`
    ]
    if (reel.kills !== null && reel.kills !== undefined) metaBits.push(`${reel.kills} 杀`)
    return `
      <article class="card" data-open="${esc(reel.id)}" tabindex="0" aria-label="${esc(reel.stem)}">
        <img src="${esc(reel.poster)}" alt="" loading="lazy" />
        <div class="card-top">
          <div class="card-left">
            <span class="badge ${badge.cls} mono">${esc(badge.text)}</span>
            <button class="fav" type="button" data-fav="${esc(reel.id)}" data-on="${fav ? '1' : '0'}" title="收藏">${ICON.star}</button>
          </div>
          <div class="card-right">
            <span class="dur mono">${esc(fmtDur(reel.duration))}</span>
            ${reel.variant ? `<span class="variant mono">${esc(reel.variant)}</span>` : ''}
          </div>
        </div>
        <div class="play-ring"><span>${ICON.play}</span></div>
        <div class="card-foot">
          <h3>${esc(prettyTitle(reel.stem))}</h3>
          <div class="meta mono">${metaBits.join('<span class="dot"></span>')}</div>
          <div class="src mono">${esc(reel.stem)}</div>
        </div>
      </article>`
  }

  function renderGrid () {
    const list = visibleReels()
    $('grid').innerHTML = list.map(cardHtml).join('')
    $('emptySlot').innerHTML = list.length === 0
      ? `<div class="empty"><h3>没有符合条件的成片</h3><p>换个筛选或清空搜索试试。</p>
           <button class="btn btn-ghost" type="button" data-clear="1">清空筛选</button></div>`
      : ''
  }

  function render () {
    renderChrome()
    renderPills()
    renderHero()
    renderGrid()
  }

  // ── Theater ────────────────────────────────────────────────────
  function openTheater (id) {
    const reel = DATA.reels.find((r) => r.id === id)
    if (!reel) return
    state.activeId = id
    $('tTitle').textContent = `${reel.stem}${reel.variant ? ` · ${reel.variant}` : ''}`
    // data.js 里的 file 是相对仓库根；本页在 prototype/ 下
    $('tVideo').src = `../${reel.file}`
    $('tVideo').poster = reel.poster
    $('tMeta').innerHTML = [
      ['时长', `${reel.duration.toFixed(2)}s`],
      ['体积', `${reel.sizeMb} MB`],
      ['分辨率', `${reel.width}×${reel.height} @${reel.fps}`],
      ['剪辑时间', reel.createdAt],
      ['本机玩家', reel.localId ?? '—'],
      ['击杀 / 段', `${reel.kills ?? '—'} / ${reel.segments ?? '—'}`],
      ['文件', reel.file.replace(/^out\//, '')]
    ].map(([k, v]) => `<dt>${esc(k)}</dt><dd class="mono">${esc(v)}</dd>`).join('')
    $('theater').dataset.open = '1'
    $('tVideo').play().catch(() => {})
  }

  function closeTheater () {
    const v = $('tVideo')
    v.pause()
    v.removeAttribute('src')
    v.load()
    $('theater').dataset.open = '0'
    state.activeId = null
  }

  // ── Toast ──────────────────────────────────────────────────────
  function toast (text) {
    const el = document.createElement('div')
    el.className = 'toast'
    el.textContent = text
    $('toasts').appendChild(el)
    setTimeout(() => el.remove(), 2200)
  }

  // ── 事件 ───────────────────────────────────────────────────────
  function toggleWide () {
    state.wide = !state.wide
    render()
  }

  for (const id of ['expandBtn', 'expandBtn2']) $(id).addEventListener('click', toggleWide)
  $('viewPoster').addEventListener('click', () => { state.view = 'poster'; render() })
  $('viewThumb').addEventListener('click', () => { state.view = 'thumb'; render() })
  $('sortBtn').addEventListener('click', () => {
    state.sort = state.sort === 'new' ? 'long' : state.sort === 'long' ? 'kills' : 'new'
    render()
  })
  $('q').addEventListener('input', (e) => { state.query = e.target.value; renderGrid() })
  $('pills').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-filter]')
    if (!btn) return
    state.filter = btn.dataset.filter
    render()
  })

  document.addEventListener('click', (e) => {
    const fav = e.target.closest('[data-fav]')
    if (fav) {
      e.stopPropagation()
      const id = fav.dataset.fav
      if (state.favs.has(id)) state.favs.delete(id)
      else state.favs.add(id)
      saveFavs()
      render()
      return
    }
    if (e.target.closest('[data-clear]')) {
      state.filter = 'all'
      state.query = ''
      $('q').value = ''
      render()
      return
    }
    if (e.target.closest('[data-retune]')) {
      toast('重新调参：原型未接剪辑台，正式版会带上这一部的参数')
      return
    }
    const open = e.target.closest('[data-open]')
    if (open) { openTheater(open.dataset.open); return }
  })

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { closeTheater(); return }
    if (e.key === 'e' || e.key === 'E') {
      if (document.activeElement && /INPUT|TEXTAREA/.test(document.activeElement.tagName)) return
      toggleWide()
    }
  })

  $('tClose').addEventListener('click', closeTheater)
  $('theater').addEventListener('click', (e) => { if (e.target.id === 'theater') closeTheater() })
  $('tRetune').addEventListener('click', () => toast('重新调参：原型未接剪辑台'))
  $('tReveal').addEventListener('click', () => toast('「在文件夹中打开」由插件 Host 提供（资源管理器），网页原型里不可用'))

  render()

  // 原型便利：index.html#open=r11 直接打开某一部的播放器（截图/演示用）
  if (state.autoOpen) {
    const id = /^r?\d+$/.test(state.autoOpen) ? `r${state.autoOpen.replace(/^r/, '').padStart(2, '0')}` : state.autoOpen
    openTheater(id)
  }
})()
