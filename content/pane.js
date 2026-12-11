// The right-side DSH pane.
//
// Zotero's main window is XUL, so the pane is a XUL box with a remote
// <browser> next to the native item pane (`#zotero-context-pane`). The browser
// loads the authenticated dsh GUI URL from `host.json` — never a bare port.

var DSHZoteroPane = (function () {
  'use strict'

  const PANE_ID = 'dsh-zr-pane'
  const SPLITTER_ID = 'dsh-zr-splitter'
  const BROWSER_ID = 'dsh-zr-browser'
  const TITLE_ID = 'dsh-zr-title'
  const STATUS_ID = 'dsh-zr-status'
  const NOT_CONNECTED_ID = 'dsh-zr-offline'

  const states = new WeakMap() // window -> {pane, splitter, browser, offline, retryTimer, resolver, url}

  function getState(win) {
    let state = states.get(win)
    if (!state) {
      state = { pane: null, splitter: null, browser: null, offline: null, retryTimer: null, resolver: null, url: '' }
      states.set(win, state)
    }
    return state
  }

  function prefWidth() {
    const value = Number(Zotero.Prefs.get('extensions.zotero.dsh-zotero-reader.paneWidth'))
    return Number.isFinite(value) && value >= 300 ? value : 460
  }

  function el(doc, tag, attrs = {}, styles = {}) {
    const node = doc.createXULElement(tag)
    for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, value)
    for (const [key, value] of Object.entries(styles)) node.style[key] = value
    return node
  }

  function buildOfflinePage(win) {
    const text = [
      '<!doctype html><html><head><meta charset="utf-8"><style>',
      ':root{color-scheme:light dark}',
      'body{margin:0;font:13px/1.7 system-ui,-apple-system,"Segoe UI",sans-serif;',
      'background:#f8fafc;color:#1e293b;padding:28px 22px}',
      '@media (prefers-color-scheme:dark){body{background:#0f172a;color:#e2e8f0}}',
      'h2{font-size:15px;margin:0 0 10px}',
      'ol{padding-left:20px;margin:10px 0}',
      'li{margin:6px 0}',
      'code{background:rgba(120,120,120,.16);padding:1px 5px;border-radius:4px;font-size:12px}',
      '.hint{margin-top:14px;font-size:12px;opacity:.72}',
      '</style></head><body>',
      '<h2>未连接到 DeepSeek Harness</h2>',
      '<ol>',
      '<li>启动 DeepSeek Harness 桌面版（本机即可）。</li>',
      '<li>确认已安装 <code>dsh-zotero-reader</code> 插件，并保持运行。</li>',
      '<li>本页每 4 秒自动重试；也可以点上方「重新连接」。</li>',
      '</ol>',
      '<div class="hint">连接信息由 ~/.dsh/dsh-zotero-reader/host.json 提供。若 DSH 装在另一台机器上，请安装插件后手动填写 GUI 地址。</div>',
      '</body></html>',
    ].join('')
    return `data:text/html;charset=utf-8,${encodeURIComponent(text)}`
  }

  function create(win) {
    const doc = win.document
    const state = getState(win)
    if (state.pane) return state

    const contextPane = doc.getElementById('zotero-context-pane')
    const parent = contextPane?.parentNode || doc.getElementById('zotero-pane-stack')
    if (!parent) return state

    const splitter = el(doc, 'splitter', {
      id: SPLITTER_ID,
      class: 'dsh-zr-splitter',
      resizebefore: 'closest',
      resizeafter: 'closest',
      collapse: 'before',
    })
    splitter.hidden = true
    splitter.style.flex = '0 0 auto'

    const pane = el(doc, 'box', {
      id: PANE_ID,
      class: 'dsh-zr-pane',
      orient: 'vertical',
      collapsed: 'true',
      flex: '0',
    })
    pane.style.width = `${prefWidth()}px`
    pane.style.minWidth = '300px'
    pane.style.height = '100%'
    pane.style.borderLeft = '1px solid rgba(120,120,120,0.28)'
    pane.style.background = 'inherit'

    const header = el(doc, 'hbox', { align: 'center', class: 'dsh-zr-header' })
    header.style.padding = '4px 6px'
    header.style.borderBottom = '1px solid rgba(120,120,120,0.22)'
    header.style.gap = '6px'

    const title = el(doc, 'label', { id: TITLE_ID, flex: '1', crop: 'end' })
    title.setAttribute('value', 'DeepSeek Harness')
    title.style.fontWeight = '600'

    const status = el(doc, 'label', { id: STATUS_ID })
    status.style.opacity = '0.75'
    status.style.fontSize = '11px'

    const insertAnnotation = el(doc, 'toolbarbutton', { label: '＋', tooltiptext: '把这条回答插入为 PDF 批注' })
    insertAnnotation.style.cssText = 'min-width:22px;padding:0 4px'

    const reload = el(doc, 'toolbarbutton', { label: '⟳', tooltiptext: '重新连接 DSH' })
    reload.style.cssText = 'min-width:22px;padding:0 4px'

    const openBrowser = el(doc, 'toolbarbutton', { label: '↗', tooltiptext: '在浏览器中打开' })
    openBrowser.style.cssText = 'min-width:22px;padding:0 4px'

    const close = el(doc, 'toolbarbutton', { label: '✕', tooltiptext: '关闭侧栏' })
    close.style.cssText = 'min-width:22px;padding:0 4px'

    header.append(title, status, insertAnnotation, reload, openBrowser, close)

    const browser = doc.createXULElement('browser')
    browser.setAttribute('id', BROWSER_ID)
    browser.setAttribute('type', 'content')
    browser.setAttribute('remote', 'true')
    browser.setAttribute('flex', '1')
    browser.setAttribute('disablehistory', 'true')
    browser.setAttribute('maychangeremoteness', 'true')
    browser.style.flex = '1'
    browser.style.minHeight = '0'
    browser.style.background = '#ffffff'

    pane.append(header, browser)
    parent.append(splitter, pane)

    state.pane = pane
    state.splitter = splitter
    state.browser = browser
    state.title = title
    state.status = status

    close.addEventListener('command', () => hide(win))
    insertAnnotation.addEventListener('command', () => {
      try {
        const api = (typeof Zotero !== 'undefined' && Zotero.DSHZotero) || null
        if (!api?.insertLastAnswerAsAnnotation) {
          setStatus(win, '插件未就绪')
          return
        }
        setStatus(win, '插入批注…')
        Promise.resolve(api.insertLastAnswerAsAnnotation(win)).catch((error) => {
          setStatus(win, '插入失败')
          Zotero.debug(`[dsh-zotero-reader] insert annotation failed: ${error?.message || error}`)
        })
      }
      catch (error) {
        Zotero.debug(`[dsh-zotero-reader] insert annotation threw: ${error?.message || error}`)
      }
    })
    reload.addEventListener('command', () => {
      if (state.url) load(win, state.url)
      else retry(win)
    })
    openBrowser.addEventListener('command', () => {
      if (!state.url) return
      try {
        Zotero.launchURL(state.url)
      }
      catch (e) { /* ignore */ }
    })
    splitter.addEventListener('command', () => {
      const width = Math.round(pane.getBoundingClientRect().width)
      if (width > 200) Zotero.Prefs.set('extensions.zotero.dsh-zotero-reader.paneWidth', width)
    })

    return state
  }

  function setStatus(win, text) {
    const state = create(win)
    if (state.status) state.status.setAttribute('value', text || '')
  }

  function ensureVisible(win) {
    const state = create(win)
    if (!state.pane) return state
    state.pane.setAttribute('collapsed', 'false')
    state.pane.hidden = false
    state.splitter.hidden = false
    if (state.status?.getAttribute('value') === undefined) state.status.setAttribute('value', '')
    return state
  }

  function hide(win) {
    const state = getState(win)
    if (!state.pane) return
    state.pane.setAttribute('collapsed', 'true')
    state.pane.hidden = true
    if (state.splitter) state.splitter.hidden = true
    stopRetry(win)
  }

  function isVisible(win) {
    const state = getState(win)
    return Boolean(state.pane && !state.pane.hidden && state.pane.getAttribute('collapsed') !== 'true')
  }

  function currentPrincipal() {
    return Services.scriptSecurityManager.getSystemPrincipal()
  }

  /** `contentTitle` of the embedded page — used as a health channel (see client.js). */
  function browserTitle(win) {
    const state = getState(win)
    try {
      return String(state.browser?.contentTitle || '')
    }
    catch (error) {
      return ''
    }
  }

  function browserLocation(win) {
    const state = getState(win)
    try {
      return String(state.browser?.currentURI?.spec || '')
    }
    catch (error) {
      return ''
    }
  }

  function load(win, url, { keepStatus = false } = {}) {
    const state = ensureVisible(win)
    if (!state.browser) return
    state.url = url
    try {
      const current = state.browser.currentURI?.spec || ''
      const target = Services.io.newURI(url)
      if (current && current.split('#')[0] === url.split('#')[0]) {
        // Same document: only the session hash changes, so dsh's SPA handles it.
        state.browser.loadURI(target, { triggeringPrincipal: currentPrincipal() })
      }
      else {
        state.browser.fixupAndLoadURIString(url, { triggeringPrincipal: currentPrincipal() })
      }
      if (!keepStatus) setStatus(win, '已连接')
    }
    catch (error) {
      Zotero.debug(`[dsh-zotero-reader] pane load failed: ${error}`)
      setStatus(win, '加载失败')
    }
  }

  /** Show the "not connected" card and keep retrying `resolver()`. */
  function showOffline(win, { resolver, message } = {}) {
    const state = ensureVisible(win)
    if (!state.browser) return
    state.resolver = resolver || null
    setStatus(win, message || '未连接')
    try {
      state.browser.fixupAndLoadURIString(buildOfflinePage(win), { triggeringPrincipal: currentPrincipal() })
    }
    catch (e) { /* ignore */ }
    startRetry(win)
  }

  function startRetry(win) {
    const state = getState(win)
    stopRetry(win)
    if (!state.resolver) return
    state.retryTimer = win.setInterval(() => retry(win), 4000)
    if (typeof state.retryTimer?.unref === 'function') state.retryTimer.unref()
  }

  function stopRetry(win) {
    const state = getState(win)
    if (state.retryTimer) {
      win.clearInterval(state.retryTimer)
      state.retryTimer = null
    }
  }

  async function retry(win) {
    const state = getState(win)
    if (!state.resolver) return
    try {
      const url = await state.resolver()
      if (url) {
        stopRetry(win)
        load(win, url)
        setStatus(win, '已连接')
      }
    }
    catch (error) {
      Zotero.debug(`[dsh-zotero-reader] retry failed: ${error}`)
    }
  }

  function open(win, { url, title } = {}) {
    const state = ensureVisible(win)
    if (title && state.title) state.title.setAttribute('value', title)
    if (url) load(win, url)
    return state
  }

  function toggle(win) {
    if (isVisible(win)) hide(win)
    else ensureVisible(win)
  }

  function destroy(win) {
    const state = getState(win)
    stopRetry(win)
    try {
      state.pane?.remove()
      state.splitter?.remove()
    }
    catch (e) { /* ignore */ }
    states.delete(win)
  }

  function destroyAll() {
    for (const win of Zotero.getMainWindows()) destroy(win)
  }

  // --- reader overlay -------------------------------------------------------
  //
  // The XUL pane above only works for the library window: Zotero's reader tab
  // paints its PDF.js content over siblings of the pane stack, so a XUL pane is
  // laid out but never seen. Inside the reader iframe we control the DOM, so the
  // dsh GUI is docked there: a fixed panel on the right, with #viewerContainer
  // shrunk so the page reflows instead of being covered.

  const readerStates = new WeakMap()
  const READER_CSS = `
#dsh-zr-host { position: absolute; top: 0; bottom: 0; left: var(--dsh-zr-left, auto); right: auto; width: var(--dsh-zr-width, 460px); display: flex; flex-direction: column; z-index: 2147483000; background: #fff; border-left: 1px solid rgba(0,0,0,.16); box-shadow: -8px 0 20px rgba(0,0,0,.10); font: 12px/1.4 system-ui, -apple-system, "Segoe UI", sans-serif; }
#dsh-zr-bar { flex: 0 0 auto; display: flex; align-items: center; gap: 6px; height: 28px; padding: 0 6px; background: #f3f4f6; border-bottom: 1px solid rgba(0,0,0,.10); color: #333; }
#dsh-zr-bar .dsh-zr-title { flex: 1 1 auto; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-weight: 600; }
#dsh-zr-bar .dsh-zr-status { color: #6b7280; font-size: 11px; }
#dsh-zr-bar button { border: 0; background: transparent; color: #444; cursor: pointer; font-size: 13px; line-height: 1; padding: 3px 5px; border-radius: 4px; }
#dsh-zr-bar button:hover { background: rgba(0,0,0,.08); }
#dsh-zr-frame { flex: 1 1 auto; width: 100%; border: 0; background: #fff; }
#dsh-zr-offline { position: absolute; inset: 28px 0 0 0; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 10px; padding: 24px; text-align: center; background: #fff; color: #374151; z-index: 2; }
#dsh-zr-offline[hidden] { display: none !important; }
#dsh-zr-offline h1 { font-size: 14px; margin: 0; }
#dsh-zr-offline p { margin: 0; color: #6b7280; }
#dsh-zr-offline button { border: 1px solid rgba(0,0,0,.15); background: #f9fafb; border-radius: 6px; padding: 5px 12px; cursor: pointer; font: inherit; }
#dsh-zr-offline button:hover { background: #eef2ff; border-color: #6366f1; color: #4338ca; }
body.dsh-zr-open #viewerContainer { right: var(--dsh-zr-shrink, 460px) !important; }
`

  // Zotero's reader iframe hosts a second iframe (pdf/web/viewer.html) that owns
  // #viewerContainer and the pages. Its docShell refuses to create frames of its
  // own (an http iframe there stays about:blank), so the panel lives in the
  // wrapper document while only the CSS shrink is injected into the PDF document.
  function findPdfDocument(win, depth = 0) {
    let doc = null
    try {
      doc = win?.document || null
    }
    catch (e) {
      return null
    }
    if (!doc || depth > 3) return null
    if (doc.getElementById('viewerContainer')) return doc
    let frames = []
    try {
      frames = Array.from(doc.querySelectorAll('iframe, browser'))
    }
    catch (e) { /* ignore */ }
    for (const frame of frames) {
      try {
        const found = findPdfDocument(frame.contentWindow, depth + 1)
        if (found) return found
      }
      catch (e) { /* ignore */ }
    }
    return null
  }

  function wrapperWindow(reader) {
    try {
      return reader?._iframeWindow || null
    }
    catch (e) {
      return null
    }
  }

  function readerDocument(reader) {
    try {
      const win = wrapperWindow(reader)
      return win?.document || findPdfDocument(win) || null
    }
    catch (e) {
      return null
    }
  }

  function pdfDocument(reader) {
    try {
      return findPdfDocument(wrapperWindow(reader))
    }
    catch (e) {
      return null
    }
  }

  // Keep the PDF pages clear of the panel: the shrink rule has to reach the
  // document that actually owns #viewerContainer.
  function syncPdfShrink(reader, width, open) {
    const doc = pdfDocument(reader)
    if (!doc || !doc.documentElement) return
    if (!doc.getElementById('dsh-zr-style-pdf')) {
      const style = doc.createElement('style')
      style.id = 'dsh-zr-style-pdf'
      style.textContent = '#viewerContainer { transition: right .12s ease-out; }'
      ;(doc.head || doc.documentElement).appendChild(style)
    }
    const root = doc.documentElement
    root.style.setProperty('--dsh-zr-shrink', `${width}px`)
    const body = doc.body
    if (body) body.classList.toggle('dsh-zr-open', Boolean(open))
    const viewer = doc.getElementById('viewerContainer')
    if (viewer) viewer.style.right = open ? `${width}px` : ''
    // The wrapper also needs the class so its own scrollbars stay consistent.
  }

  function readerWidth() {
    const value = Number(Zotero.Prefs.get('extensions.zotero.dsh-zotero-reader.paneWidth'))
    return Number.isFinite(value) && value >= 300 ? value : 460
  }

  // On a HiDPI Zotero build the reader iframe lays out wider than the window
  // (innerWidth 2560 CSS on a 2575-physical-px window at dpr 1.5), so anchoring
  // with `right: 0` pushes the panel off-screen. Derive the really visible width
  // from the main window's outer size and keep the panel inside it.
  function visibleRightEdge(doc) {
    const win = doc?.defaultView
    const inner = Number(win?.innerWidth) || 0
    if (!inner) return 0
    let guess = inner
    try {
      const main = Zotero.getMainWindow()
      const dpr = Number(win?.devicePixelRatio) || 1
      const outer = Number(main?.outerWidth) || 0
      if (outer > 0) {
        const candidate = Math.round(outer / dpr)
        if (candidate > 320 && candidate < inner - 8) guess = candidate
      }
    }
    catch (e) { /* ignore */ }
    return guess
  }

  function applyReaderLayout(doc) {
    const width = readerWidth()
    const right = visibleRightEdge(doc) || readerWidth()
    const inner = Number(doc?.defaultView?.innerWidth) || right
    const overhang = Math.max(0, inner - right)
    const root = doc.documentElement
    root.style.setProperty('--dsh-zr-width', `${width}px`)
    root.style.setProperty('--dsh-zr-left', `${Math.max(0, right - width)}px`)
    root.style.setProperty('--dsh-zr-shrink', `${overhang + width}px`)
    return { width, right, overhang }
  }

  function ensureStyle(doc) {
    applyReaderLayout(doc)
    if (doc.getElementById('dsh-zr-style')) return
    const style = doc.createElement('style')
    style.id = 'dsh-zr-style'
    style.textContent = READER_CSS
    ;(doc.head || doc.documentElement).appendChild(style)
  }

  function isReaderOpen(reader) {
    const state = readerStates.get(reader)
    const doc = readerDocument(reader)
    return Boolean(state?.host && state.host.isConnected && doc?.getElementById('dsh-zr-host'))
  }

  function ensureReaderPane(reader) {
    const doc = readerDocument(reader)
    if (!doc || !doc.body) return null
    ensureStyle(doc)
    applyReaderLayout(doc)
    let state = readerStates.get(reader)
    if (state?.host?.isConnected && state.doc === doc) return state
    if (state?.host?.isConnected) {
      try {
        state.host.remove()
      }
      catch (e) { /* ignore */ }
      readerStates.delete(reader)
    }
    const host = doc.createElement('div')
    host.id = 'dsh-zr-host'
    const bar = doc.createElement('div')
    bar.id = 'dsh-zr-bar'
    const title = doc.createElement('span')
    title.className = 'dsh-zr-title'
    title.textContent = 'DeepSeek Harness'
    const status = doc.createElement('span')
    status.className = 'dsh-zr-status'
    const reload = doc.createElement('button')
    reload.type = 'button'
    reload.textContent = '⟳'
    reload.title = '重新加载'
    const external = doc.createElement('button')
    external.type = 'button'
    external.textContent = '↗'
    external.title = '在浏览器中打开'
    const close = doc.createElement('button')
    close.type = 'button'
    close.textContent = '✕'
    close.title = '关闭侧栏'
    bar.append(title, status, reload, external, close)
    const frame = doc.createElement('iframe')
    frame.id = 'dsh-zr-frame'
    frame.setAttribute('allow', 'clipboard-write; clipboard-read; fullscreen')
    frame.setAttribute('referrerpolicy', 'no-referrer')
    const offline = doc.createElement('div')
    offline.id = 'dsh-zr-offline'
    offline.hidden = true
    host.append(bar, frame, offline)
    doc.body.appendChild(host)
    doc.body.classList.add('dsh-zr-open')
    syncPdfShrink(reader, applyReaderLayout(doc).width, true)

    state = { doc, host, bar, title, status, frame, offline, url: '', retryTimer: null, resolver: null, message: '' }
    readerStates.set(reader, state)

    close.addEventListener('click', () => closeReader(reader))
    reload.addEventListener('click', () => {
      if (state.url) {
        try {
          state.frame.src = state.url
        }
        catch (e) { /* ignore */ }
      }
    })
    external.addEventListener('click', () => {
      try {
        if (state.url) Zotero.launchURL(state.url)
      }
      catch (e) { /* ignore */ }
    })
    const onKey = (event) => {
      if (event.key === 'Escape' && isReaderOpen(reader) && !event.defaultPrevented) {
        closeReader(reader)
      }
    }
    doc.addEventListener('keydown', onKey, true)
    return state
  }

  function setReaderStatus(reader, text) {
    const state = readerStates.get(reader)
    if (state?.status) state.status.textContent = String(text || '')
  }

  function setReaderTitle(reader, text) {
    const state = readerStates.get(reader)
    if (state?.title) state.title.textContent = String(text || 'DeepSeek Harness')
  }

  function loadInReader(reader, url) {
    const state = ensureReaderPane(reader)
    if (!state) return null
    state.url = String(url || '')
    state.offline.hidden = true
    state.retryTimer && clearInterval(state.retryTimer)
    state.retryTimer = null
    try {
      if (state.frame.getAttribute('src') !== state.url) state.frame.setAttribute('src', state.url)
    }
    catch (e) {
      Zotero.debug(`[dsh-zotero-reader] frame src failed: ${e}`)
    }
    return state
  }

  function showOfflineInReader(reader, { message = '未连接', resolver = null } = {}) {
    const state = ensureReaderPane(reader)
    if (!state) return null
    state.offline.hidden = false
    state.resolver = typeof resolver === 'function' ? resolver : null
    const text = String(message || '')
    state.offline.innerHTML = `<h1>未连接到 DeepSeek Harness</h1>`
      + `<p>${text ? `${text}<br>` : ''}请确认 DSH 桌面版已启动，然后点击重试。</p>`
      + '<button type="button" id="dsh-zr-retry">重新连接</button>'
    const button = state.offline.querySelector('#dsh-zr-retry')
    button?.addEventListener('click', () => retryReader(reader))
    state.retryTimer && clearInterval(state.retryTimer)
    state.retryTimer = setInterval(() => {
      if (!isReaderOpen(reader)) return
      retryReader(reader).catch(() => {})
    }, 4000)
    return state
  }

  async function retryReader(reader) {
    const state = readerStates.get(reader)
    if (!state?.resolver) return
    setReaderStatus(reader, '连接中…')
    try {
      const url = await state.resolver()
      if (!url) return
      loadInReader(reader, url)
      setReaderStatus(reader, '已连接')
    }
    catch (error) {
      setReaderStatus(reader, '未连接')
    }
  }

  function closeReader(reader) {
    const state = readerStates.get(reader)
    const doc = state?.doc || readerDocument(reader)
    if (state) {
      state.retryTimer && clearInterval(state.retryTimer)
      try {
        state.host?.remove()
      }
      catch (e) { /* ignore */ }
      readerStates.delete(reader)
    }
    try {
      doc?.body?.classList.remove('dsh-zr-open')
    }
    catch (e) { /* ignore */ }
    syncPdfShrink(reader, 0, false)
  }

  function closeAllReaders() {
    let closed = 0
    for (const reader of Zotero.Reader?._readers || []) {
      if (readerStates.has(reader)) {
        closeReader(reader)
        closed += 1
      }
    }
    return closed
  }

  function readerOverlayInfo(reader) {
    const doc = readerDocument(reader)
    const host = doc?.getElementById('dsh-zr-host')
    if (!doc || !host) return { present: false }
    const rect = host.getBoundingClientRect()
    const style = doc.defaultView.getComputedStyle(host)
    const frame = doc.getElementById('dsh-zr-frame')
    return {
      present: true,
      rect: { x: Math.round(rect.x), y: Math.round(rect.y), w: Math.round(rect.width), h: Math.round(rect.height) },
      position: style.position,
      zIndex: style.zIndex,
      display: style.display,
      visibility: style.visibility,
      opacity: style.opacity,
      top: style.top,
      width: style.width,
      frameSrc: frame ? String(frame.getAttribute('src') || '').slice(0, 80) : null,
      frameRect: frame ? (() => { const r = frame.getBoundingClientRect(); return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) } })() : null,
      bodyClass: doc.body?.className || '',
      hitTest: (() => {
        const probe = (x, y) => {
          const el = doc.elementFromPoint(x, y)
          if (!el) return null
          const chain = []
          let node = el
          for (let i = 0; i < 5 && node; i += 1) {
            chain.push(`${node.tagName.toLowerCase()}${node.id ? `#${node.id}` : ''}.${String(node.className || '').slice(0, 24)}`)
            node = node.parentElement
          }
          return chain.join(' < ')
        }
        return {
          inPane: probe(Math.round(rect.x + 40), Math.round(rect.y + 60)),
          midPane: probe(Math.round(rect.x + rect.width / 2), Math.round(rect.y + rect.height / 2)),
          leftOfPane: probe(Math.round(rect.x - 80), Math.round(rect.y + 60)),
        }
      })(),
      viewerRight: (() => {
        const viewer = doc.getElementById('viewerContainer')
        if (!viewer) return null
        const s = doc.defaultView.getComputedStyle(viewer)
        return { right: s.right, rectW: Math.round(viewer.getBoundingClientRect().width) }
      })(),
    }
  }

  function documentTree(reader) {
    const out = []
    const visit = (doc, depth) => {
      if (!doc || depth > 3) return
      let frames = []
      try {
        frames = Array.from(doc.querySelectorAll('iframe, browser'))
      }
      catch (e) { /* ignore */ }
      out.push({
        depth,
        url: String(doc.URL || '').slice(0, 80),
        hasViewerContainer: Boolean(doc.getElementById('viewerContainer')),
        hasToolbar: Boolean(doc.querySelector('.toolbar')),
        hasSidebarToggle: Boolean(doc.getElementById('sidebarToggle')),
        hasHost: Boolean(doc.getElementById('dsh-zr-host')),
        hasButton: Boolean(doc.getElementById('dsh-zr-toolbar-button')),
        hasApp: Boolean(doc.defaultView?.PDFViewerApplication),
        canvasCount: doc.querySelectorAll('canvas').length,
        toolbarRect: (() => {
          const tb = doc.querySelector('.toolbar')
          if (!tb) return null
          const r = tb.getBoundingClientRect()
          return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height), buttons: tb.querySelectorAll('button').length }
        })(),
        viewerRect: (() => {
          const vc = doc.getElementById('viewerContainer')
          if (!vc) return null
          const r = vc.getBoundingClientRect()
          return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) }
        })(),
        frames: frames.slice(0, 6).map((f) => `${f.tagName.toLowerCase()}[${f.getAttribute('src') ? 'src' : 'nosrc'}]`),
        bodyChildren: Array.from(doc.body?.children || []).slice(0, 8).map((el) => `${el.tagName.toLowerCase()}${el.id ? `#${el.id}` : ''}.${String(el.className || '').slice(0, 20)}`),
      })
      for (const frame of frames) {
        try {
          const child = frame.contentDocument
          if (child) visit(child, depth + 1)
        }
        catch (e) { /* ignore */ }
      }
    }
    visit(readerDocument(reader), 0)
    return out
  }

  return {
    open, hide, toggle, load, ensureVisible, isVisible, setStatus, browserTitle, browserLocation,
    showOffline, retry, destroy, destroyAll,
    isReaderOpen, loadInReader, showOfflineInReader, closeReader, closeAllReaders,
    setReaderStatus, setReaderTitle, readerDocument, pdfDocument, readerOverlayInfo, documentTree,
    PANE_ID, BROWSER_ID, TITLE_ID, STATUS_ID,
  }
})()
