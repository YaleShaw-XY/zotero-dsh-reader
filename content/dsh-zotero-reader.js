// dsh-zotero-reader — Zotero side entry point (loaded by bootstrap.js).
//
// Responsibilities:
//   1. own the bridge token shared with the dsh host plugin;
//   2. serve a small JSON API on Zotero's local HTTP server (127.0.0.1:23119)
//      so dsh can read the reading context, PDF text and notes, and write notes;
//   3. dock the dsh GUI in a right-side pane and send selection / page /
//      screenshot questions into the dsh session bound to the current item.

var DSHZotero = (function () {
  'use strict'

  const TOKEN_HEADER = 'x-dsh-zotero-token'
  const SIDECAR_HEADER = 'x-dsh-zotero-reader-token'
  const HOST_CACHE_MS = 2000
  const SELECTION_MAX_AGE = 10 * 60 * 1000
  const PLUGIN_VERSION = '0.1.6'

  let pluginID = 'dsh-zotero-reader@dsh.local'
  let rootURI = ''
  let tokenCache = { token: '', at: 0 }
  let hostCache = { info: null, at: 0 }
  let toolbarHandler = null
  let notifierID = null
  let lastError = null
  let lastMenu = null
  const selectionByTab = new Map()
  const integratedReaders = new WeakSet()

  // --- paths / files ---------------------------------------------------------

  function profileDir() {
    try {
      if (Zotero.Profile?.dir) return Zotero.Profile.dir
    }
    catch (e) { /* ignore */ }
    try {
      return Services.dirsvc.get('ProfD', Components.interfaces.nsIFile).path
    }
    catch (e) {
      return null
    }
  }

  function homeDir() {
    try {
      return Services.dirsvc.get('Home', Components.interfaces.nsIFile).path
    }
    catch (e) {
      return null
    }
  }

  function join(...parts) {
    const filtered = parts.filter((part) => part !== null && part !== undefined && part !== '')
    if (typeof PathUtils?.join === 'function') return PathUtils.join(...filtered)
    return filtered.join('/').replace(/\/{2,}/g, '/')
  }

  // Pref defaults from prefs.js are not always loaded for profile add-ons that
  // were registered by hand, so every reader goes through these helpers.
  function pref(name) {
    try {
      return Zotero.Prefs.get(`extensions.zotero.dsh-zotero-reader.${name}`)
    }
    catch (e) {
      return undefined
    }
  }

  function prefBool(name, fallback) {
    const value = pref(name)
    return typeof value === 'boolean' ? value : fallback
  }

  function prefNumber(name, fallback) {
    const value = Number(pref(name))
    return Number.isFinite(value) && value > 0 ? value : fallback
  }

  function prefString(name, fallback) {
    const value = pref(name)
    return typeof value === 'string' && value.trim() ? value.trim() : fallback
  }

  function dshHome() {
    const configured = prefString('dshHome', '')
    if (configured) return configured
    const home = homeDir()
    return home ? join(home, '.dsh') : null
  }

  function dataDir() {
    const home = dshHome()
    return home ? join(home, 'dsh-zotero-reader') : null
  }

  function tokenPath() {
    const profile = profileDir()
    return profile ? join(profile, 'dsh-zotero-reader', 'bridge-token') : null
  }

  function hostInfoPath() {
    const dir = dataDir()
    return dir ? join(dir, 'host.json') : null
  }

  async function readTextFile(path) {
    if (!path) return null
    try {
      const text = await Zotero.File.getContentsAsync(path)
      return text === null || text === undefined ? null : String(text)
    }
    catch (e) {
      return null
    }
  }

  async function writeTextFile(path, text) {
    if (!path) throw new Error('无法定位写入路径')
    const dir = path.replace(/[\\/][^\\/]+$/, '')
    try {
      await Zotero.File.createDirectoryIfMissingAsync(dir)
    }
    catch (e) { /* ignore */ }
    await Zotero.File.putContentsAsync(path, text)
  }

  function randomToken() {
    try {
      const generator = Components.classes['@mozilla.org/security/random-generator;1']
        .getService(Components.interfaces.nsIRandomGenerator)
      const bytes = generator.getNextBytes(32)
      return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')
    }
    catch (e) {
      const parts = []
      for (let i = 0; i < 4; i += 1) parts.push(Services.uuid.generateUUID().toString().replace(/[^a-z0-9]/gi, ''))
      return parts.join('') + Date.now().toString(16)
    }
  }

  async function ensureToken({ refresh = false } = {}) {
    if (!refresh && tokenCache.token && Date.now() - tokenCache.at < 60_000) return tokenCache.token
    const path = tokenPath()
    if (path && !refresh) {
      const existing = (await readTextFile(path))?.trim()
      if (existing) {
        tokenCache = { token: existing, at: Date.now() }
        return existing
      }
    }
    const token = randomToken()
    if (path) await writeTextFile(path, `${token}\n`)
    tokenCache = { token, at: Date.now() }
    return token
  }

  async function loadHostInfo({ fresh = false } = {}) {
    if (!fresh && hostCache.info && Date.now() - hostCache.at < HOST_CACHE_MS) return hostCache.info
    let info = null
    const raw = await readTextFile(hostInfoPath())
    if (raw) {
      try {
        info = JSON.parse(raw)
      }
      catch (e) {
        info = null
      }
    }
    hostCache = { info, at: Date.now() }
    return info
  }

  // --- http helpers ----------------------------------------------------------

  function headerOf(headers, name) {
    if (!headers) return ''
    const wanted = name.toLowerCase()
    for (const key of Object.keys(headers)) {
      if (key.toLowerCase() === wanted) {
        const value = headers[key]
        return Array.isArray(value) ? String(value[0] ?? '') : String(value ?? '')
      }
    }
    return ''
  }

  function jsonResponse(status, payload) {
    return [status, 'application/json', JSON.stringify(payload)]
  }

  function fail(status, code, message) {
    return jsonResponse(status, { ok: false, error: { code, message } })
  }

  // --- reader helpers --------------------------------------------------------

  function readers() {
    try {
      return Zotero.Reader._readers || []
    }
    catch (e) {
      return []
    }
  }

  function readerForAttachment(attachmentID) {
    try {
      return readers().find((reader) => reader?.itemID === attachmentID) || null
    }
    catch (e) {
      return null
    }
  }

  function readerForItem(itemID) {
    try {
      const attachment = DSHZoteroItems.bestPdf(Zotero.Items.get(itemID))
      return attachment ? readerForAttachment(attachment.id) : null
    }
    catch (e) {
      return null
    }
  }

  function focusedReader() {
    try {
      // Zotero_Tabs lives on the main window, not in this sandbox's global.
      const win = Zotero.getMainWindow()
      const zt = win?.Zotero_Tabs || win?.window?.Zotero_Tabs
      const tabID = zt?.selectedID
      const reader = tabID ? Zotero.Reader.getByTabID(tabID) : null
      if (reader) return reader
      const all = readers()
      return all.length ? all[all.length - 1] : null
    }
    catch (e) {
      return null
    }
  }

  function selectionWindows(reader) {
    const out = []
    const wrapper = reader?._iframeWindow
    const visit = (win, depth) => {
      if (!win || depth > 3) return
      out.push(win)
      let frames = []
      try {
        frames = Array.from(win.document?.querySelectorAll?.('iframe, frame') || [])
      }
      catch (e) {
        frames = []
      }
      for (const frame of frames) {
        let child = null
        try {
          child = frame.contentWindow
        }
        catch (e) {
          child = null
        }
        visit(child, depth + 1)
      }
    }
    try {
      visit(wrapper?.wrappedJSObject ?? wrapper, 0)
    }
    catch (e) { /* ignore */ }
    return out
  }

  function pageOfSelection(selection) {
    try {
      let node = selection.anchorNode
      if (node && node.nodeType === 3) node = node.parentElement
      const pageElement = node?.closest?.('.page')
      const number = Number(pageElement?.getAttribute('data-page-number'))
      if (number) return number
    }
    catch (e) { /* ignore */ }
    return 0
  }

  function collectSelectionRects(selection) {
    try {
      if (!selection?.rangeCount) return []
      return Array.from(selection.getRangeAt(0).getClientRects())
        .filter((rect) => rect.width > 1 && rect.height > 1)
        .slice(0, 200)
        .map((rect) => ({
          left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom,
        }))
    }
    catch (e) {
      return []
    }
  }

  function liveSelection(reader) {
    for (const win of selectionWindows(reader)) {
      let selection = null
      try {
        selection = win.getSelection?.()
      }
      catch (e) {
        selection = null
      }
      if (!selection || selection.isCollapsed) continue
      const text = String(selection).trim()
      if (!text) continue
      return {
        text,
        page: pageOfSelection(selection) || DSHZoteroText.currentPageNumber(reader),
        // Keep the viewport rects: the selection is cleared on right-click, but
        // "screenshot of the selection" still needs its geometry.
        rects: collectSelectionRects(selection),
      }
    }
    return null
  }

  function cachedSelection(reader) {
    const record = reader?.tabID ? selectionByTab.get(reader.tabID) : null
    if (record && Date.now() - record.at < SELECTION_MAX_AGE) return record
    return liveSelection(reader)
  }

  function snapshotSelection(reader) {
    const selection = liveSelection(reader)
    if (!selection) return null
    const record = { ...selection, at: Date.now() }
    if (reader.tabID) selectionByTab.set(reader.tabID, record)
    return record
  }

  async function readerPayload(reader, { selection = null, includePageText = true, useCachedSelection = true } = {}) {
    if (!reader) return null
    const item = Zotero.Items.get(reader.itemID)
    if (!item) return null
    const attachment = item.isAttachment?.() === true ? item : null
    const meta = await DSHZoteroItems.meta(item)
    const selected = selection || (useCachedSelection ? cachedSelection(reader) : null)
    const page = Number(selected?.page) || DSHZoteroText.currentPageNumber(reader)
    const pageCount = DSHZoteroText.pageCount(reader)
    let pageText = ''
    if (prefBool('includePageText', true)) {
      pageText = await DSHZoteroText.pageText(reader, page)
    }
    let quoteBefore = ''
    let quoteAfter = ''
    if (selected?.text && pageText) {
      const located = DSHZoteroText.locateQuote(pageText, selected.text)
      if (located.found) {
        quoteBefore = located.before
        quoteAfter = located.after
      }
    }
    const attachmentKey = attachment?.key || meta.bestAttachmentKey || ''
    return {
      item: { ...meta, attachmentKey },
      reader: {
        page,
        pageCount,
        pageLabel: DSHZoteroText.pageLabel(reader, page),
        selection: selected?.text || '',
        quoteBefore,
        quoteAfter,
        pageText,
        tabID: reader.tabID,
      },
      attachmentKey,
    }
  }

  // --- dsh sidecar calls -----------------------------------------------------

  async function dshRequest(op, payload, { timeout = 180000 } = {}) {
    const info = await loadHostInfo()
    const base = info?.sidecar?.url
    const token = info?.sidecar?.token
    if (!base || !token) {
      const error = new Error('没有找到 DSH 连接信息（~/.dsh/dsh-zotero-reader/host.json），请先启动 DeepSeek Harness 桌面版。')
      error.code = 'dsh-not-running'
      throw error
    }
    let response
    try {
      response = await Zotero.HTTP.request('POST', `${String(base).replace(/\/+$/, '')}/${op}`, {
        headers: {
          'Content-Type': 'application/json',
          [SIDECAR_HEADER]: token,
        },
        body: JSON.stringify(payload || {}),
        timeout,
        responseType: 'json',
      })
    }
    catch (error) {
      lastError = { stage: `request:${op}`, code: 'dsh-unreachable', message: String(error?.message || error), at: Date.now() }
      const wrapped = new Error(`无法连接 DSH（${error?.message || error}）。`)
      wrapped.code = 'dsh-unreachable'
      throw wrapped
    }
    const data = response?.response ?? null
    if (!data?.ok) {
      const wrapped = new Error(data?.error?.message || `DSH 返回了错误（HTTP ${response?.status}）。`)
      wrapped.code = data?.error?.code || 'dsh-error'
      throw wrapped
    }
    return data
  }

  function toast(text, { error = false } = {}) {
    try {
      const window = Zotero.getMainWindow()
      const progress = new Zotero.ProgressWindow({ closeOnClick: true })
      progress.changeHeadline('DeepSeek Harness')
      progress.addDescription(String(text))
      progress.show()
      progress.startCloseTimer(error ? 8000 : 3000)
      return progress
    }
    catch (e) {
      Zotero.debug(`[dsh-zotero-reader] toast: ${text}`)
      return null
    }
  }

  function shortTitle(title) {
    const text = String(title || 'DSH').trim()
    return text.length > 26 ? `${text.slice(0, 26)}…` : text
  }

  function dshResolver(payloadForOpen) {
    return async () => {
      try {
        const result = await dshRequest('open', payloadForOpen, { timeout: 20000 })
        return result.url || null
      }
      catch (e) {
        return null
      }
    }
  }

  async function openSidebar(reader, { fresh = false } = {}) {
    const win = Zotero.getMainWindow()
    if (!win) return
    const raw = reader ? Zotero.Items.get(reader.itemID) : Zotero.getActiveZoteroPane()?.getSelectedItems?.()?.[0]
    // A reader hands us the PDF attachment; sessions are bound per parent item.
    const item = raw ? DSHZoteroItems.parentOf(raw) : null
    const attachment = raw && raw.isAttachment() ? raw : DSHZoteroItems.bestPdf(item)
    const payload = item
      ? {
          itemKey: item.key,
          attachmentKey: attachment?.key || '',
          title: item.getField('title'),
          fresh: Boolean(fresh),
        }
      : {}
    try {
      const result = await dshRequest('open', payload, { timeout: 25000 })
      if (result.archivedOld && !fresh) toast('原对话已归档，已新建一个对话。')
      if (reader) showInReader(reader, result.url, item, { fresh })
      else DSHZoteroPane.open(win, { url: result.url, title: `DSH · ${shortTitle(item?.getField('title'))}` })
    }
    catch (error) {
      lastError = { stage: 'open', code: error.code || '', message: String(error.message || error), at: Date.now() }
      const offline = { message: error.code === 'dsh-not-running' ? '未连接' : '连接失败', resolver: dshResolver(payload) }
      DSHZoteroPane.showOffline(win, offline)
      toast(error.message, { error: true })
    }
  }

  function showInReader(reader, url, item, { fresh = false } = {}) {
    const win = Zotero.getMainWindow()
    if (win && url) DSHZoteroPane.load(win, url)
    DSHZoteroPane.setStatus(win, '已连接')
    if (item) win?.document?.getElementById(DSHZoteroPane.TITLE_ID)?.setAttribute('value', `DSH · ${shortTitle(item.getField('title'))}`)
    // client.js reports broken sessions through document.title; recover once by
    // dropping the binding and creating a fresh conversation.
    if (!fresh && reader) {
      const timer = win.setTimeout(() => {
        const title = DSHZoteroPane.browserTitle(win)
        if (!title.startsWith('DSHZR · failed')) return
        toast('这段会话已失效，正在新建…')
        lastError = { stage: 'resume', code: 'session-lost', message: title, at: Date.now() }
        openSidebar(reader, { fresh: true }).catch((e) => Zotero.debug(`[dsh-zotero-reader] fresh open failed: ${e}`))
      }, 6000)
      win.setTimeout(() => win.clearTimeout(timer), 30000)
    }
  }

  async function sendAsk(reader, { kind, question, selection = null, screenshotDataUrl = null, useCachedSelection = true }) {
    const win = Zotero.getMainWindow()
    if (!win || !reader) return
    let context
    try {
      context = await readerPayload(reader, { selection, useCachedSelection })
      if (!context) throw new Error('读不到当前文献的上下文。')
    }
    catch (error) {
      toast(error.message, { error: true })
      return
    }
    const payload = {
      itemKey: context.item.key,
      attachmentKey: context.attachmentKey,
      title: context.item.title,
      item: context.item,
      reader: context.reader,
      question: String(question || '').trim(),
      kind,
    }
    if (screenshotDataUrl) {
      payload.screenshot = {
        dataUrl: screenshotDataUrl,
        name: `zotero-${context.item.key || 'item'}-p${context.reader.page}-${Date.now()}.png`,
      }
    }
    try {
      const result = await dshRequest('ask', payload)
      if (result.archivedOld) toast('原对话已归档，已新建一个对话继续。')
      showInReader(reader, result.url, { getField: () => context.item.title })
      DSHZoteroPane.setStatus(Zotero.getMainWindow(), screenshotDataUrl ? '截图已发送' : '已发送')
    }
    catch (error) {
      const offline = {
        message: error.code === 'dsh-not-running' ? '未连接' : '发送失败',
        resolver: dshResolver({
          itemKey: payload.itemKey,
          attachmentKey: payload.attachmentKey,
          title: payload.title,
        }),
      }
      DSHZoteroPane.showOffline(Zotero.getMainWindow(), offline)
      toast(error.message, { error: true })
    }
  }

  // --- answer -> rich annotation ---------------------------------------------

  function zoteroApiBase() {
    const port = String(Zotero.Prefs.get('extensions.zotero.httpServer.port') || 23119)
    return `http://127.0.0.1:${port}`
  }

  async function zoteroPluginJson(pathname, payload, { timeout = 20000 } = {}) {
    const response = await Zotero.HTTP.request('POST', `${zoteroApiBase()}${pathname}`, {
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload || {}),
      timeout,
      responseType: 'json',
    })
    return response?.response ?? null
  }

  function sessionIdFromPane(win) {
    try {
      const uri = DSHZoteroPane.browserLocation(win) || ''
      const match = /[#&]session=([A-Za-z0-9_%\-]+)/.exec(uri)
      return match ? decodeURIComponent(match[1]) : ''
    }
    catch (e) {
      return ''
    }
  }

  /** Take the latest answer of the bound conversation and insert it as a PDF annotation. */
  async function insertLastAnswerAsAnnotation(win = Zotero.getMainWindow()) {
    const reader = focusedReader()
    if (!reader) {
      toast('请先在 Zotero 里打开一篇 PDF。', { error: true })
      return { ok: false, reason: 'no-reader' }
    }
    const raw = Zotero.Items.get(reader.itemID)
    const item = raw ? DSHZoteroItems.parentOf(raw) : null

    const rich = (typeof Zotero !== 'undefined' && Zotero.RichAnnotations) || null
    if (!rich || typeof rich.createAnnotation !== 'function' || typeof rich.buildComment !== 'function') {
      toast('没有安装 rich-annotations 插件，无法插入富文本批注。', { error: true })
      return { ok: false, reason: 'no-rich-annotations' }
    }

    DSHZoteroPane.setStatus(win, '读取回答…')
    let markdown = ''
    let sessionId = sessionIdFromPane(win)
    try {
      const result = await dshRequest('last-answer', sessionId ? { sessionId } : { itemKey: item?.key || '' }, { timeout: 25000 })
      markdown = String(result.markdown || '')
      sessionId = String(result.sessionId || sessionId || '')
    }
    catch (error) {
      DSHZoteroPane.setStatus(win, '读取失败')
      toast(error.message || '读取回答失败', { error: true })
      return { ok: false, reason: 'no-answer', error: String(error.message || error) }
    }
    if (!markdown.trim()) {
      DSHZoteroPane.setStatus(win, '没有回答')
      toast('这条对话里还没有回答。', { error: true })
      return { ok: false, reason: 'empty' }
    }

    try {
      const pageIndex = typeof DSHZoteroText.currentPageNumber === 'function' ? DSHZoteroText.currentPageNumber(reader) : 0
      const comment = rich.buildComment({
        meta: {
          title: 'DSH 回答',
          model: 'DeepSeek Harness',
          session: sessionId,
          page: String(pageIndex + 1),
        },
        body: markdown,
      })
      const created = await rich.createAnnotation(reader, comment, null)
      DSHZoteroPane.setStatus(win, '已插入批注')
      toast(`已插入批注（第 ${pageIndex + 1} 页）。点页面上的便签图标查看。`)
      return { ok: true, annotationKey: created?.key || '', page: pageIndex + 1, chars: markdown.length }
    }
    catch (error) {
      DSHZoteroPane.setStatus(win, '插入失败')
      toast(String(error.message || error), { error: true })
      return { ok: false, reason: 'create-failed', error: String(error.message || error) }
    }
  }

  // --- ask dialog ------------------------------------------------------------

  function askPanel(win) {
    const doc = win.document
    let panel = doc.getElementById('dsh-zr-ask-panel')
    if (panel) return panel

    panel = doc.createXULElement('panel')
    panel.id = 'dsh-zr-ask-panel'
    panel.setAttribute('level', 'top')
    panel.setAttribute('noautofocus', 'false')

    const box = doc.createElement('div')
    box.style.cssText = 'display:flex;flex-direction:column;gap:8px;padding:12px;width:400px;font:13px/1.6 system-ui,-apple-system,"Segoe UI",sans-serif;'

    const title = doc.createElement('div')
    title.id = 'dsh-zr-ask-title'
    title.style.cssText = 'font-weight:600;font-size:13px;'

    const preview = doc.createElement('div')
    preview.id = 'dsh-zr-ask-preview'
    preview.style.cssText = 'display:none;max-height:110px;overflow:auto;white-space:pre-wrap;font-size:12px;opacity:.85;background:rgba(120,120,120,.10);padding:6px 8px;border-radius:6px;'

    const input = doc.createElement('textarea')
    input.id = 'dsh-zr-ask-input'
    input.rows = 3
    input.placeholder = '想问什么？可留空，DSH 会解释这部分并说明它在全文中的作用'
    input.style.cssText = 'width:100%;box-sizing:border-box;resize:vertical;font:13px/1.6 inherit;padding:6px 8px;border-radius:6px;border:1px solid rgba(120,120,120,.45);background:Canvas;color:CanvasText;'

    const actions = doc.createElement('div')
    actions.style.cssText = 'display:flex;justify-content:flex-end;gap:8px;'

    const hint = doc.createElement('div')
    hint.textContent = '⌘/Ctrl + Enter 发送 · Esc 取消'
    hint.style.cssText = 'flex:1;font-size:11px;opacity:.6;align-self:center;'

    const cancel = doc.createElement('button')
    cancel.textContent = '取消'
    cancel.style.cssText = 'padding:4px 12px;border-radius:6px;border:1px solid rgba(120,120,120,.45);background:transparent;color:inherit;cursor:pointer;'

    const send = doc.createElement('button')
    send.textContent = '询问 DSH'
    send.style.cssText = 'padding:4px 14px;border-radius:6px;border:1px solid #2563eb;background:#2563eb;color:#fff;cursor:pointer;font-weight:600;'

    actions.append(hint, cancel, send)
    box.append(title, preview, input, actions)
    panel.appendChild(box)
    const popupSet = doc.getElementById('mainPopupSet') || doc.documentElement
    popupSet.appendChild(panel)

    function close() {
      panel.hidePopup()
      panel._dshzrSubmit = null
    }

    cancel.addEventListener('click', close)
    send.addEventListener('click', () => {
      const handler = panel._dshzrSubmit
      const value = input.value
      close()
      handler?.(value)
    })
    input.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        close()
      }
      else if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
        event.preventDefault()
        send.click()
      }
    })
    return panel
  }

  function openAskDialog(win, { title, preview = '', placeholder = '', onSend }) {
    const panel = askPanel(win)
    panel.querySelector('#dsh-zr-ask-title').textContent = title || '询问 DeepSeek Harness'
    const previewNode = panel.querySelector('#dsh-zr-ask-preview')
    if (preview) {
      previewNode.textContent = preview
      previewNode.style.display = 'block'
    }
    else {
      previewNode.style.display = 'none'
    }
    const input = panel.querySelector('#dsh-zr-ask-input')
    input.value = ''
    if (placeholder) input.placeholder = placeholder
    panel._dshzrSubmit = onSend
    try {
      const { screenX, screenY } = win;
      const width = Math.round(win.innerWidth / 2)
      panel.openPopupAtScreen(screenX + width - 220, screenY + 120, false)
    }
    catch (e) {
      try {
        panel.openPopup(null, 'overlap', 40, 40, false, false)
      }
      catch (inner) { /* ignore */ }
    }
    win.setTimeout(() => input.focus(), 50)
    return panel
  }

  function closeAskDialog(win) {
    try {
      win.document.getElementById('dsh-zr-ask-panel')?.hidePopup()
    }
    catch (e) { /* ignore */ }
  }

  // --- question entry points -------------------------------------------------

  function askAboutSelection(reader, preset = null) {
    // Right-clicking clears the PDF.js selection before the menu command runs,
    // so the snapshot taken on mouseup/selectionchange is the reliable source.
    const selection = preset || cachedSelection(reader) || snapshotSelection(reader)
    if (!selection?.text) {
      toast('请先在 PDF 里选中一段文字或公式，再右键询问。', { error: true })
      return
    }
    openAskDialog(Zotero.getMainWindow(), {
      title: `询问 DSH · 第 ${selection.page} 页 · 选中内容`,
      preview: selection.text.length > 260 ? `${selection.text.slice(0, 260)}…` : selection.text,
      onSend: (question) => sendAsk(reader, { kind: 'selection', question, selection }),
    })
  }

  function askAboutPage(reader) {
    const page = DSHZoteroText.currentPageNumber(reader)
    openAskDialog(Zotero.getMainWindow(), {
      title: `询问 DSH · 第 ${page} 页`,
      onSend: (question) => sendAsk(reader, { kind: 'page', question, useCachedSelection: false }),
    })
  }

  function askAboutScreenshot(reader, dataUrl, rect) {
    openAskDialog(Zotero.getMainWindow(), {
      title: `询问 DSH · 截图（第 ${DSHZoteroText.currentPageNumber(reader)} 页）`,
      preview: rect
        ? `已截取 ${Math.round(rect.right - rect.left)} × ${Math.round(rect.bottom - rect.top)} 像素的区域。`
        : '已截取所选区域。',
      onSend: (question) => sendAsk(reader, { kind: 'screenshot', question, screenshotDataUrl: dataUrl }),
    })
  }

  function startScreenshot(reader) {
    closeAskDialog(Zotero.getMainWindow())
    const started = DSHZoteroScreenshot.startRegionCapture(reader, {
      onDone: (dataUrl, rect) => askAboutScreenshot(reader, dataUrl, rect),
      onCancel: () => { /* silent */ },
    })
    if (!started) toast('无法在当前阅读器上框选截图。', { error: true })
  }

  function screenshotSelection(reader, preset = null) {
    const selection = preset || cachedSelection(reader)
    const dataUrl = DSHZoteroScreenshot.captureSelection(reader, selection)
    if (!dataUrl) {
      // The live selection is gone (right-click cleared it); fall back to the
      // interactive marquee instead of failing.
      toast('没有可截图的选中区域，改为框选。')
      startScreenshot(reader)
      return
    }
    askAboutScreenshot(reader, dataUrl, null)
  }

  // --- reader integration ----------------------------------------------------

  const TOOLBAR_BUTTON_ID = 'dsh-zr-toolbar-button'

  function ensureToolbarButton(reader) {
    try {
      const doc = DSHZoteroText.frameWindow(reader)?.document
      if (!doc) return false
      if (doc.getElementById(TOOLBAR_BUTTON_ID)) return true
      const toolbar = doc.querySelector('.toolbar') || doc.getElementById('toolbar')
      if (!toolbar) return false
      const button = doc.createElement('button')
      button.id = TOOLBAR_BUTTON_ID
      button.className = 'toolbar-button dsh-zr-toolbar-button'
      button.title = '询问 DSH（在右侧栏打开 DeepSeek Harness）'
      button.setAttribute('aria-label', 'DSH')
      button.innerHTML = '<svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true">'
        + '<rect x="0.8" y="0.8" width="14.4" height="14.4" rx="3.4" fill="#4D6BFE"/>'
        + '<path d="M8 3.4c-2.5 0-4.6 1.8-4.6 4 0 1.2.62 2.28 1.6 3l-.42 1.78 1.9-.96c.48.13 1 .2 1.52.2 2.5 0 4.6-1.8 4.6-4s-2.1-4.02-4.6-4.02z" fill="#fff"/>'
        + '</svg><span style="margin-left:4px;font:600 11px/1 system-ui;">DSH</span>'
      button.addEventListener('click', () => {
        const win = Zotero.getMainWindow()
        if (win && DSHZoteroPane.isVisible(win)) {
          DSHZoteroPane.hide(win)
          return
        }
        openSidebar(reader).catch((e) => Zotero.debug(`[dsh-zotero-reader] open pane failed: ${e}`))
      })
      const anchor = doc.getElementById('context-pane-toggle')
      if (anchor?.parentNode) anchor.parentNode.insertBefore(button, anchor)
      else toolbar.appendChild(button)
      return true
    }
    catch (e) {
      Zotero.debug(`[dsh-zotero-reader] toolbar button failed: ${e}`)
      return false
    }
  }

  function scheduleToolbarEnsure() {
    let attempts = 0
    const tick = () => {
      attempts += 1
      let missing = 0
      for (const reader of readers()) {
        if (!ensureToolbarButton(reader)) missing += 1
      }
      if (missing && attempts < 20) setTimeout(tick, 1500)
    }
    setTimeout(tick, 600)
  }

  function hookSelectionWindows(reader) {
    let hooked = 0
    for (const win of selectionWindows(reader)) {
      try {
        const doc = win.document
        if (!doc || doc.__dshzrSelectionHooked) continue
        const record = () => snapshotSelection(reader)
        const recordOnDown = (event) => {
          // Right-click (button 2) clears the selection right after mousedown;
          // this is the last moment the geometry is still available.
          if (event?.button === 2) record()
        }
        doc.addEventListener('mousedown', recordOnDown, true)
        doc.addEventListener('mouseup', record, true)
        doc.addEventListener('keyup', record, true)
        doc.addEventListener('selectionchange', record, true)
        doc.__dshzrSelectionHooked = true
        hooked += 1
      }
      catch (e) { /* ignore */ }
    }
    return hooked
  }

  function integrateReader(reader) {
    if (!reader || integratedReaders.has(reader)) return
    integratedReaders.add(reader)

    try {
      hookSelectionWindows(reader)
    }
    catch (e) { /* ignore */ }

    // The inner PDF.js viewer document appears only after the frame loads.
    let attempts = 0
    const timer = setInterval(() => {
      attempts += 1
      try {
        hookSelectionWindows(reader)
      }
      catch (e) { /* ignore */ }
      if (attempts > 20) clearInterval(timer)
    }, 1000)

    try {
      if (typeof reader._openContextMenu === 'function' && !reader.__dshzrMenuPatched) {
        const original = reader._openContextMenu.bind(reader)
        reader._openContextMenu = function patched(params) {
          try {
            const groups = Array.isArray(params?.itemGroups) ? params.itemGroups : (params.itemGroups = [])
            // Right-clicking in the PDF clears the window selection, so fall
            // back to the snapshot recorded on the last mouseup.
            const selection = cachedSelection(reader)
            lastMenu = {
              keys: (() => { try { return Object.keys(params || {}) } catch (e) { return [] } })(),
              selectionText: String(params?.selectionText || params?.text || '').slice(0, 200),
              hasAnnotation: Boolean(params?.annotation),
              snapshotText: String(selection?.text || '').slice(0, 200),
              windowSelection: (() => { try { return String(liveSelection(reader)?.text || '').slice(0, 200) } catch (e) { return '' } })(),
              at: Date.now(),
            }
            const selectionText = selection?.text || lastMenu.selectionText || lastMenu.windowSelection
            // Captured once: the live selection is gone by the time a command runs.
            const captured = selection?.text ? selection : null
            const items = []
            if (selection?.text) {
              items.push({
                label: '询问 DSH 关于这段内容…',
                onCommand: () => askAboutSelection(reader, captured),
              })
            }
            items.push({
              label: '截图提问（框选区域）…',
              onCommand: () => startScreenshot(reader),
            })
            if (selection?.text) {
              items.push({
                label: '截图提问（选中区域）…',
                onCommand: () => screenshotSelection(reader, captured),
              })
            }
            items.push({
              label: '询问 DSH（当前页）…',
              onCommand: () => askAboutPage(reader),
            })
            items.push({
              label: '在侧栏打开 DSH',
              onCommand: () => openSidebar(reader),
            })
            // Put the DSH entries first so they are visible without scrolling.
            groups.unshift(items)
          }
          catch (e) {
            Zotero.debug(`[dsh-zotero-reader] menu patch failed: ${e}`)
          }
          return original(params)
        }
        reader.__dshzrMenuPatched = true
      }
    }
    catch (e) { /* ignore */ }

    ensureToolbarButton(reader)
  }

  function integrateAllReaders() {
    for (const reader of readers()) integrateReader(reader)
  }

  function registerToolbar() {
    if (toolbarHandler) return
    toolbarHandler = (event) => {
      try {
        const { reader, doc, append } = event
        if (!reader || !doc || typeof append !== 'function') return
        integrateReader(reader)
        if (doc.getElementById(TOOLBAR_BUTTON_ID)) return
        const button = doc.createElement('button')
        button.id = TOOLBAR_BUTTON_ID
        button.className = 'toolbarButton dsh-zr-toolbar-button'
        button.textContent = 'DSH'
        button.title = '询问 DeepSeek Harness（侧栏）'
        button.setAttribute('aria-label', 'DSH')
        button.style.cssText = 'font:600 12px system-ui;padding:0 8px;min-width:34px;height:24px;margin:0 2px;border-radius:5px;'
        button.addEventListener('click', () => {
          const win = Zotero.getMainWindow()
          if (win && DSHZoteroPane.isVisible(win)) {
            DSHZoteroPane.hide(win)
            return
          }
          openSidebar(reader).catch((e) => Zotero.debug(`[dsh-zotero-reader] open pane failed: ${e}`))
        })
        append(button)
      }
      catch (e) {
        Zotero.debug(`[dsh-zotero-reader] toolbar: ${e}`)
      }
    }
    try {
      Zotero.Reader.registerEventListener('renderToolbar', toolbarHandler, pluginID)
    }
    catch (e) {
      Zotero.debug(`[dsh-zotero-reader] registerToolbar failed: ${e}`)
    }
  }

  function unregisterToolbar() {
    if (!toolbarHandler) return
    try {
      Zotero.Reader.unregisterEventListener?.('renderToolbar', toolbarHandler)
    }
    catch (e) { /* ignore */ }
    try {
      Zotero.Reader._registeredListeners?.get('renderToolbar')?.delete(toolbarHandler)
    }
    catch (e) { /* ignore */ }
    toolbarHandler = null
  }

  function registerNotifier() {
    if (notifierID) return
    notifierID = Zotero.Notifier.registerObserver({
      notify: (event, type, ids) => {
        if (type !== 'tab') return
        if (event === 'close') {
          for (const id of ids) selectionByTab.delete(id)
          return
        }
        integrateAllReaders()
        for (const reader of readers()) ensureToolbarButton(reader)
      },
    }, ['tab'], 'dsh-zotero-reader')
  }

  function unregisterNotifier() {
    if (!notifierID) return
    try {
      Zotero.Notifier.unregisterObserver(notifierID)
    }
    catch (e) { /* ignore */ }
    notifierID = null
  }

  // --- HTTP API --------------------------------------------------------------

  const endpointPaths = []

  function defineEndpoint(path, handler, { auth = true } = {}) {
    const Endpoint = function () { }
    Endpoint.prototype = {
      supportedMethods: ['POST'],
      supportedDataTypes: ['application/json'],
      allowRequestsFromUnsafeWebContent: true,
      init: async (request) => {
        try {
          if (auth) {
            const expected = await ensureToken()
            const provided = headerOf(request?.headers, TOKEN_HEADER)
            if (!expected || provided !== expected) {
              return fail(403, 'bad-token', 'dsh-zotero-reader: token 不匹配。请重启 Zotero 与 DSH 让两端重新读取 bridge-token。')
            }
          }
          const result = await handler(request?.data && typeof request.data === 'object' ? request.data : {}, request)
          return jsonResponse(200, { ok: true, ...(result || {}) })
        }
        catch (error) {
          Zotero.debug(`[dsh-zotero-reader] ${path} failed: ${error?.stack || error}`)
          return fail(500, 'internal', String(error?.message || error))
        }
      },
    }
    Zotero.Server.Endpoints[path] = Endpoint
    endpointPaths.push(path)
  }

  async function contextFor(payload = {}) {
    let reader = null
    if (payload.tabID) {
      try {
        reader = Zotero.Reader.getByTabID(payload.tabID)
      }
      catch (e) { /* ignore */ }
    }
    if (!reader && payload.itemKey) {
      const item = await DSHZoteroItems.resolve(payload.itemKey)
      if (item) reader = readerForItem(item.id)
    }
    if (!reader) reader = focusedReader()

    if (reader) {
      const context = await readerPayload(reader)
      const item = Zotero.Items.get(reader.itemID)
      return {
        itemKey: item?.key || '',
        item: context.item,
        reader: context.reader,
        selection: context.reader.selection,
        page: context.reader.page,
        pageCount: context.reader.pageCount,
        open: true,
      }
    }

    if (payload.itemKey) {
      const item = await DSHZoteroItems.resolve(payload.itemKey)
      if (item) {
        const meta = await DSHZoteroItems.meta(item)
        return { itemKey: meta.key, item: meta, reader: null, open: false }
      }
    }
    return { itemKey: '', item: null, reader: null, open: false, reason: '没有打开的阅读器，也没有指定 itemKey' }
  }

  async function textFor(payload = {}) {
    const maxChars = Math.min(Math.max(Number(payload.maxChars) || 20000, 500), 60000)
    const offset = Math.max(Number(payload.offset) || 0, 0)
    const page = Number(payload.page) || 0

    let attachment = null
    if (payload.attachmentKey) attachment = await DSHZoteroItems.resolve(payload.attachmentKey)
    if (!attachment && payload.itemKey) {
      const item = await DSHZoteroItems.resolve(payload.itemKey)
      attachment = item ? DSHZoteroItems.bestPdf(item) : null
    }
    if (!attachment) throw new Error('找不到 PDF 附件：请提供 attachmentKey 或带 PDF 的 itemKey')

    const reader = readerForAttachment(attachment.id)
    if (page && reader) {
      const text = await DSHZoteroText.pageText(reader, page)
      const sliced = text.slice(offset, offset + maxChars)
      return {
        attachmentKey: attachment.key,
        page,
        exact: true,
        chars: text.length,
        truncated: offset + maxChars < text.length,
        text: sliced,
      }
    }

    const full = await DSHZoteroText.fullText_forItem(attachment.id, Number(payload.maxPages) || 0)
    const sliced = full.text.slice(offset, offset + maxChars)
    return {
      attachmentKey: attachment.key,
      page: page || null,
      exact: false,
      note: page ? '该附件当前没有打开阅读器，无法精确按页提取；这里返回的是按页序拼接的全文，请结合上下文定位。' : undefined,
      totalPages: full.totalPages,
      extractedPages: full.pages,
      chars: full.text.length,
      truncated: offset + maxChars < full.text.length,
      text: sliced,
    }
  }

  async function openFor(payload = {}) {
    let attachment = null
    if (payload.attachmentKey) attachment = await DSHZoteroItems.resolve(payload.attachmentKey)
    if (!attachment && payload.itemKey) {
      const item = await DSHZoteroItems.resolve(payload.itemKey)
      attachment = item ? DSHZoteroItems.bestPdf(item) : null
    }
    if (!attachment) throw new Error('找不到可打开的 PDF 附件')
    const page = Math.max(1, Number(payload.page) || 1)
    const location = { pageIndex: page - 1 }
    try {
      await Zotero.Reader.open(attachment.id, location)
    }
    catch (e) {
      await Zotero.Reader.open(attachment.id)
    }
    return { attachmentKey: attachment.key, page }
  }

  async function debugFor() {
    const report = {
      pluginID,
      version: PLUGIN_VERSION,
      zotero: Zotero.version || Services.appinfo.version,
      tokenPath: tokenPath(),
      hostInfoPath: hostInfoPath(),
      toolbarRegistered: Boolean(toolbarHandler),
      notifierRegistered: Boolean(notifierID),
      integratedReaders: integratedReaders.size,
      lastError,
      lastMenu,
      lastCapture: (typeof DSHZoteroScreenshot !== 'undefined' ? DSHZoteroScreenshot.lastCapture : null),
    }
    try {
      const win = Zotero.getMainWindow()
      const zt = win?.Zotero_Tabs
      report.tabs = {
        selectedID: zt?.selectedID ?? null,
        hasZoteroTabs: Boolean(zt),
        items: Array.isArray(zt?._tabs)
          ? zt._tabs.map((tab) => ({ id: tab?.id, type: tab?.type, title: String(tab?.title || '').slice(0, 40) }))
          : null,
      }
    }
    catch (e) {
      report.tabs = { error: String(e) }
    }
    const list = readers()
    report.readerCount = list.length
    report.readers = list.map((reader) => {
      let doc = null
      let dom = null
      let frameWindow = null
      try {
        frameWindow = DSHZoteroText.frameWindow(reader)
        doc = frameWindow?.document || null
      }
      catch (e) { /* ignore */ }
      if (doc) {
        try {
          const buttons = Array.from(doc.querySelectorAll('button, toolbarbutton')).slice(0, 40).map((el) => ({
            tag: el.tagName.toLowerCase(),
            id: el.id || '',
            cls: String(el.className || '').slice(0, 50),
            title: (el.getAttribute('title') || '').slice(0, 40),
            text: (el.textContent || '').trim().slice(0, 24),
          }))
          const containers = []
          for (const selector of ['#toolbar', '.toolbar', '#toolbarViewer', '#topbar', '.topbar', '#sidebarContainer', '#viewerContainer']) {
            const el = doc.querySelector(selector)
            if (el) containers.push({ selector, tag: el.tagName.toLowerCase(), id: el.id || '', cls: String(el.className || '').slice(0, 40) })
          }
          dom = { buttons, containers, hasApp: Boolean(frameWindow?.PDFViewerApplication), title: String(doc.title || '') }
        }
        catch (e) {
          dom = { error: String(e) }
        }
      }
      return {
        tabID: reader?.tabID ?? null,
        itemID: reader?.itemID ?? null,
        hasIframe: Boolean(reader?._iframeWindow),
        integrated: integratedReaders.has(reader),
        menuPatched: Boolean(reader?.__dshzrMenuPatched),
        overlay: DSHZoteroPane.isReaderOpen(reader),
        overlayInfo: DSHZoteroPane.readerOverlayInfo(reader),
        docs: DSHZoteroPane.documentTree(reader),
        dom,
      }
    })
    try {
      const win = Zotero.getMainWindow()
      const doc = win?.document
      const pane = doc?.getElementById('dsh-zr-pane')
      const splitter = doc?.getElementById('dsh-zr-splitter')
      const browser = doc?.getElementById('dsh-zr-browser')
      const contextPane = doc?.getElementById('zotero-context-pane')
      const rect = pane?.getBoundingClientRect?.()
      report.pane = {
        exists: Boolean(pane),
        collapsed: pane ? Boolean(pane.collapsed) : null,
        hidden: pane ? Boolean(pane.hidden) : null,
        width: pane?.getAttribute('width') ?? null,
        flex: pane?.getAttribute('flex') ?? null,
        rect: rect ? { w: Math.round(rect.width), h: Math.round(rect.height), x: Math.round(rect.x) } : null,
        parent: pane?.parentNode ? `${pane.parentNode.tagName}#${pane.parentNode.id}` : null,
        siblingBefore: splitter?.parentNode === pane?.parentNode && splitter?.nextElementSibling === pane,
        contextPaneParent: contextPane?.parentNode ? `${contextPane.parentNode.tagName}#${contextPane.parentNode.id}` : null,
        browserUrl: browser ? String(browser.currentURI?.spec || '').slice(0, 120) : null,
      }
      const box = (el) => {
        if (!el) return null
        const r = el.getBoundingClientRect?.()
        return {
          tag: el.tagName,
          id: el.id || '',
          hidden: Boolean(el.hidden || el.getAttribute('collapsed') === 'true'),
          w: r ? Math.round(r.width) : null,
          h: r ? Math.round(r.height) : null,
          x: r ? Math.round(r.x) : null,
          y: r ? Math.round(r.y) : null,
        }
      }
      report.layout = {
        innerWidth: win?.innerWidth ?? null,
        innerHeight: win?.innerHeight ?? null,
        stack: box(doc?.getElementById('zotero-pane-stack')),
        tabsDeck: box(doc?.getElementById('tabs-deck')),
        contextPane: box(contextPane),
        contextHost: box(contextPane?.parentNode),
        contextHostParent: box(contextPane?.parentNode?.parentNode),
        pane: box(pane),
        paneOffsetParent: pane?.offsetParent ? `${pane.offsetParent.tagName}#${pane.offsetParent.id}` : null,
        selectedTabContent: box(doc?.getElementById(win?.Zotero_Tabs?.selectedID)),
      }
    }
    catch (e) {
      report.pane = { error: String(e) }
    }
    try {
      const reader = list[0]
      if (reader) {
        const frameWindow = DSHZoteroText.frameWindow(reader)
        const app = frameWindow?.PDFViewerApplication
        const current = Number(app?.pdfViewer?.currentPageNumber) || 1
        const probe = {
          hasFrameWindow: Boolean(frameWindow),
          hasApp: Boolean(app),
          hasPdfDocument: Boolean(app?.pdfDocument),
          pageNumber: current,
          numPages: app?.pdfDocument?.numPages ?? null,
          prefIncludePageText: Zotero.Prefs.get('extensions.zotero.dsh-zotero-reader.includePageText'),
        }
        try {
          const page = await app?.pdfDocument?.getPage(current)
          probe.pageType = Object.prototype.toString.call(page)
          probe.pageKeys = Object.keys(page || {}).slice(0, 30)
          probe.pageProto = Object.getOwnPropertyNames(Object.getPrototypeOf(page) || {}).slice(0, 70)
          probe.docProto = Object.getOwnPropertyNames(Object.getPrototypeOf(app.pdfDocument) || {}).slice(0, 70)
        }
        catch (e) {
          probe.pageError = String(e?.message || e)
        }
        try {
          const text = await DSHZoteroText.pageText(reader, current)
          probe.textLen = text.length
          probe.textHead = text.slice(0, 120)
        }
        catch (e) {
          probe.textError = String(e?.message || e)
        }
        report.textProbe = probe
      }
    }
    catch (e) {
      report.textProbe = { error: String(e) }
    }
    return report
  }

  function noteDomFor(payload) {
    const win = Zotero.getMainWindow()
    const zt = win?.Zotero_Tabs
    const tabs = Array.isArray(zt?._tabs) ? zt._tabs : []
    let tab = null
    if (payload?.tabID) tab = tabs.find((item) => item?.id === payload.tabID)
    if (!tab) {
      const selected = tabs.find((item) => item?.id === zt?.selectedID)
      if (selected && String(selected.type || '').startsWith('note')) tab = selected
    }
    if (!tab) tab = [...tabs].reverse().find((item) => String(item?.type || '').startsWith('note'))
    if (!tab) throw new Error('没有打开的笔记标签页')
    const container = win.document.getElementById(tab.id)
    if (!container) throw new Error(`找不到笔记标签页容器：${tab.id}`)
    const nodes = []
    const walk = (element, depth) => {
      if (!element || nodes.length >= payload?.limit || depth > 8) return
      const tag = String(element.tagName || '').toLowerCase()
      if (!tag) return
      const text = String(element.textContent || '').replace(/\s+/g, ' ').trim()
      const node = {
        depth,
        tag,
        id: element.id || '',
        cls: String(element.className || '').slice(0, 60),
        textLen: text.length,
        text: text.slice(0, 80),
        children: element.children ? element.children.length : 0,
      }
      if (tag === 'iframe' || tag === 'browser') {
        node.src = String(element.getAttribute('src') || element.currentURI?.spec || '').slice(0, 140)
      }
      nodes.push(node)
      for (const child of Array.from(element.children || [])) walk(child, depth + 1)
      if (payload?.frames !== false && (tag === 'iframe' || tag === 'browser') && depth < 3) {
        let inner = null
        try {
          inner = element.contentDocument || element.contentWindow?.document || null
        }
        catch (e) { /* cross-origin: ignore */ }
        if (inner?.documentElement) {
          const frameNode = {
            depth: depth + 1,
            tag: '#document',
            id: '',
            cls: '',
            textLen: String(inner.body?.textContent || '').replace(/\s+/g, ' ').trim().length,
            text: String(inner.body?.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 200),
            children: inner.body?.children ? inner.body.children.length : 0,
            frame: true,
          }
          nodes.push(frameNode)
          walk(inner.body, depth + 2)
        }
      }
    }
    walk(container, 0)
    return {
      tab: { id: tab.id, type: tab.type, title: String(tab.title || '').slice(0, 60) },
      nodes,
    }
  }

  async function registerEndpoints() {
    if (!Zotero.Server?.Endpoints) {
      // The HTTP server module may not be loaded yet (plugins can start first).
      return new Promise((resolve) => {
        let attempts = 0
        const timer = setInterval(() => {
          attempts += 1
          if (Zotero.Server?.Endpoints) {
            clearInterval(timer)
            registerEndpoints().then(resolve)
          }
          else if (attempts >= 15) {
            clearInterval(timer)
            Zotero.debug('[dsh-zotero-reader] Zotero.Server.Endpoints never appeared; HTTP API disabled')
            resolve()
          }
        }, 1000)
        if (typeof timer?.unref === 'function') timer.unref()
      })
    }
    if (endpointPaths.length) return
    const definitions = {
      'ping': async () => ({
        plugin: 'dsh-zotero-reader',
        version: PLUGIN_VERSION,
        zotero: Zotero.version || Services.appinfo.version,
        api: ['ping', 'context', 'text', 'open', 'notes.list', 'notes.read', 'notes.write', 'notes.delete', 'notes.repair', 'debug', 'ui.open', 'ui.close', 'ui.open-note', 'ui.note-dom', 'ui.insert-annotation'],
      }),
      'context': (payload) => contextFor(payload),
      'text': (payload) => textFor(payload),
      'open': (payload) => openFor(payload),
      'notes.list': (payload) => DSHZoteroNotes.list(payload.itemKey || payload.key),
      'notes.read': (payload) => DSHZoteroNotes.read(payload.noteKey, payload.itemKey),
      'notes.write': (payload) => DSHZoteroNotes.write(payload),
      'notes.delete': (payload) => DSHZoteroNotes.remove(payload.noteKey || payload.key),
      'notes.repair': (payload) => DSHZoteroNotes.repairMath(payload.noteKey || payload.key),
      'debug': () => debugFor(),
      'ui.note-dom': async (payload) => noteDomFor(payload),
      'ui.open': async () => {
        const reader = focusedReader()
        if (!reader) throw new Error('没有打开的阅读器')
        await openSidebar(reader)
        return { tabID: reader.tabID, itemID: reader.itemID }
      },
      'ui.ask': async (payload) => {
        const reader = focusedReader()
        if (!reader) throw new Error('没有打开的阅读器')
        const selection = payload?.selection
          ? { text: String(payload.selection), page: Number(payload.page) || 0 }
          : null
        await sendAsk(reader, {
          kind: String(payload?.kind || (selection ? 'selection' : 'page')),
          question: String(payload?.question || ''),
          selection,
        })
        return { ok: true, kind: payload?.kind || 'selection' }
      },
      'ui.screenshot': async (payload) => {
        const reader = focusedReader()
        if (!reader) throw new Error('没有打开的阅读器')
        if (payload?.useSelection) screenshotSelection(reader)
        else startScreenshot(reader)
        return { ok: true, mode: payload?.useSelection ? 'selection' : 'region' }
      },
      'ui.ask-dialog': async () => {
        const reader = focusedReader()
        if (!reader) throw new Error('没有打开的阅读器')
        askAboutSelection(reader)
        return { ok: true }
      },
      'ui.close': async () => {
        const closed = DSHZoteroPane.closeAllReaders()
        DSHZoteroPane.hide(Zotero.getMainWindow())
        return { closed, visible: DSHZoteroPane.isVisible(Zotero.getMainWindow()) }
      },
      // Open a note in a Zotero tab (handy after the agent writes one).
      'ui.open-note': async (payload) => {
        const note = await DSHZoteroItems.resolve(payload?.noteKey || payload?.key)
        if (!note || !DSHZoteroItems.isNote(note)) throw new Error(`找不到笔记：${payload?.noteKey || payload?.key}`)
        const win = Zotero.getMainWindow()
        const tabs = win?.Zotero_Tabs
        if (!tabs || typeof tabs.add !== 'function') throw new Error('当前 Zotero 窗口无法打开笔记标签页')
        const title = (() => {
          try { return note.getNoteTitle() || '笔记' }
          catch (e) { return '笔记' }
        })()
        tabs.add({
          type: 'note-unloaded',
          title,
          data: { itemID: note.id },
          select: true,
        })
        try { win.focus() }
        catch (e) { /* ignore */ }
        return { ok: true, noteKey: note.key, itemID: note.id, title }
      },
      // Turn the latest dsh answer into a rich PDF annotation (needs rich-annotations).
      'ui.insert-annotation': async () => insertLastAnswerAsAnnotation(Zotero.getMainWindow()),
      'ui.pane': async () => {
        const win = Zotero.getMainWindow()
        const doc = win?.document
        const browser = doc?.getElementById(DSHZoteroPane.BROWSER_ID)
        return {
          ok: true,
          visible: win ? DSHZoteroPane.isVisible(win) : false,
          paneRect: (() => {
            try {
              const pane = doc?.getElementById(DSHZoteroPane.PANE_ID)
              if (!pane) return null
              const r = pane.getBoundingClientRect()
              return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) }
            }
            catch (e) { return null }
          })(),
          browserRect: (() => {
            try {
              if (!browser) return null
              const r = browser.getBoundingClientRect()
              return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) }
            }
            catch (e) { return null }
          })(),
          currentURI: (() => { try { return browser?.currentURI?.spec || '' } catch (e) { return '' } })(),
          contentTitle: (() => { try { return browser?.contentTitle || '' } catch (e) { return '' } })(),
          contentPrincipal: (() => { try { return browser?.contentPrincipal?.origin || '' } catch (e) { return '' } })(),
          webProgress: (() => { try { return browser?.webProgress?.isLoadingDocument ? 'loading' : 'idle' } catch (e) { return '' } })(),
        }
      },
      'ui.host': async (payload) => {
        const win = Zotero.getMainWindow()
        if (!win) throw new Error('没有 Zotero 主窗口')
        let url = String(payload?.url || '')
        if (!url) {
          const info = await loadHostInfo({ fresh: true })
          url = info?.gui?.url || ''
        }
        if (!url) throw new Error('没有可用的 DSH 地址')
        DSHZoteroPane.load(win, url)
        return { ok: true, url: url.slice(0, 120), visible: DSHZoteroPane.isVisible(win) }
      },
      'ui.host-close': async () => {
        const win = Zotero.getMainWindow()
        if (win) DSHZoteroPane.hide(win)
        return { ok: true, visible: win ? DSHZoteroPane.isVisible(win) : false }
      },
      'ui.probe': async (payload) => {
        const reader = focusedReader()
        if (!reader) throw new Error('没有打开的阅读器')
        const doc = DSHZoteroPane.readerDocument(reader)
        if (!doc) throw new Error('没有阅读器文档')
        const mode = String(payload?.mode || 'info')
        const pdfDoc = DSHZoteroPane.pdfDocument(reader) || doc
        const viewer = doc.getElementById('viewerContainer') || pdfDoc.getElementById('viewerContainer')
        const host = doc.getElementById('dsh-zr-host')
        if (mode === 'hide-pdf' && viewer) viewer.style.visibility = 'hidden'
        if (mode === 'show-pdf' && viewer) viewer.style.visibility = ''
        if (mode === 'outline' && host) {
          host.style.outline = '6px solid magenta'
          host.style.background = '#ffe4f0'
          if (viewer) viewer.style.visibility = 'hidden'
        }
        if (mode === 'restore' && host) {
          host.style.outline = ''
          host.style.background = '#fff'
          if (viewer) viewer.style.visibility = ''
        }
        if (mode === 'red' && host) {
          host.style.position = 'absolute'
          host.style.left = '0px'
          host.style.top = '0px'
          host.style.right = 'auto'
          host.style.bottom = 'auto'
          host.style.width = '400px'
          host.style.height = '300px'
          host.style.background = 'red'
          host.style.outline = '4px solid blue'
          if (viewer) viewer.style.visibility = 'hidden'
        }
        if (mode === 'testframe-main') {
          const mainWin = Zotero.getMainWindow()
          const mdoc = mainWin.document
          let test = mdoc.getElementById('dsh-zr-testframe-main')
          if (!test) {
            test = mdoc.createElementNS('http://www.w3.org/1999/xhtml', 'iframe')
            test.id = 'dsh-zr-testframe-main'
            test.setAttribute('style', 'position:fixed;left:0;top:0;width:420px;height:220px;z-index:2147483000;border:3px solid #16a34a;background:#fff')
            mdoc.documentElement.appendChild(test)
          }
          test.setAttribute('src', String(payload?.url || 'http://127.0.0.1:23119/dsh-zotero-reader/ping'))
        }
        if (mode === 'testframe') {
          let test = doc.getElementById('dsh-zr-testframe')
          if (!test) {
            test = doc.createElement('iframe')
            test.id = 'dsh-zr-testframe'
            test.setAttribute('style', 'position:absolute;left:0;top:0;width:420px;height:220px;z-index:2147483000;border:3px solid #16a34a;background:#fff')
            doc.body.appendChild(test)
          }
          test.setAttribute('src', String(payload?.url || 'http://127.0.0.1:23119/dsh-zotero-reader/ping'))
        }
        if (mode === 'navframe') {
          const frame = doc.getElementById('dsh-zr-frame')
          if (frame) {
            try {
              frame.contentWindow.location.replace(String(payload?.url || frame.getAttribute('src') || ''))
            }
            catch (e) {
              return { mode, navError: String(e) }
            }
          }
        }
        if (mode === 'css' && host) {
          host.style.position = 'absolute'
          host.style.left = `${Number(payload?.left ?? 0)}px`
          host.style.top = `${Number(payload?.top ?? 0)}px`
          host.style.right = 'auto'
          host.style.bottom = 'auto'
          host.style.width = `${Number(payload?.width ?? 400)}px`
          host.style.height = `${Number(payload?.height ?? 300)}px`
          host.style.background = String(payload?.background || 'red')
          host.style.outline = '4px solid blue'
          host.style.zIndex = '2147483000'
          if (payload?.hidePdf && viewer) viewer.style.visibility = 'hidden'
        }
        if (mode === 'fixed' && host) {
          host.style.position = 'fixed'
          host.style.left = 'auto'
          host.style.top = `${Number(payload?.top ?? 100)}px`
          host.style.right = `${Number(payload?.right ?? 0)}px`
          host.style.bottom = 'auto'
          host.style.width = `${Number(payload?.width ?? 460)}px`
          host.style.height = `${Number(payload?.height ?? 300)}px`
          host.style.background = String(payload?.background || 'lime')
          host.style.outline = '4px solid blue'
          if (payload?.hidePdf && viewer) viewer.style.visibility = 'hidden'
        }
        const style = host ? doc.defaultView.getComputedStyle(host) : null
        const bodyInfo = Array.from(doc.body?.children || []).map((el) => {
          const s = doc.defaultView.getComputedStyle(el)
          const r = el.getBoundingClientRect()
          return {
            tag: `${el.tagName.toLowerCase()}${el.id ? `#${el.id}` : ''}`,
            position: s.position, zIndex: s.zIndex, display: s.display, visibility: s.visibility, opacity: s.opacity, transform: s.transform.slice(0, 24),
            rect: { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) },
          }
        })
        const mainWin = Zotero.getMainWindow()
        const mainMetrics = mainWin ? {
          innerWidth: mainWin.innerWidth,
          innerHeight: mainWin.innerHeight,
          outerWidth: mainWin.outerWidth,
          outerHeight: mainWin.outerHeight,
          dpr: mainWin.devicePixelRatio,
          screenWidth: mainWin.screen?.width,
          availWidth: mainWin.screen?.availWidth,
          mozInnerScreenX: mainWin.mozInnerScreenX,
        } : null
        const wrapperWin = (() => { try { return reader._iframeWindow } catch (e) { return null } })()
        const wrapperFrame = (() => {
          try {
            const frame = wrapperWin?.document?.querySelector('#primary-view iframe, iframe')
            if (!frame) return null
            const r = frame.getBoundingClientRect()
            return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height), src: String(frame.getAttribute('src') || '').slice(0, 60) }
          }
          catch (e) { return null }
        })()
        const frameInfo = (() => {
          try {
            const frame = doc.getElementById('dsh-zr-frame')
            if (!frame) return null
            const fdoc = frame.contentDocument
            return {
              src: String(frame.getAttribute('src') || '').slice(0, 90),
              hadContent: Boolean(fdoc),
              ready: fdoc?.readyState || null,
              title: fdoc?.title || null,
              url: String(fdoc?.URL || '').slice(0, 90),
              htmlLen: fdoc?.documentElement?.outerHTML?.length || 0,
              bodyLen: fdoc?.body?.innerHTML?.length || 0,
              head: String(fdoc?.body?.innerHTML || '').slice(0, 160),
            }
          }
          catch (e) {
            return { error: String(e) }
          }
        })()
        return {
          mode,
          frameInfo,
          main: mainMetrics,
          screenOrigin: { x: doc.defaultView.mozInnerScreenX, y: doc.defaultView.mozInnerScreenY },
          wrapper: wrapperWin ? {
            innerWidth: wrapperWin.innerWidth,
            innerHeight: wrapperWin.innerHeight,
            dpr: wrapperWin.devicePixelRatio,
            screenX: wrapperWin.mozInnerScreenX,
            screenY: wrapperWin.mozInnerScreenY,
          } : null,
          wrapperFrame,
          hasViewer: Boolean(viewer),
          hasHost: Boolean(host),
          hostRect: host ? (() => { const r = host.getBoundingClientRect(); return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) } })() : null,
          hostStyle: style ? { position: style.position, zIndex: style.zIndex, display: style.display, visibility: style.visibility } : null,
          viewport: { innerWidth: doc.defaultView.innerWidth, innerHeight: doc.defaultView.innerHeight, dpr: doc.defaultView.devicePixelRatio },
          htmlStyle: (() => { const s = doc.defaultView.getComputedStyle(doc.documentElement); return { transform: s.transform.slice(0, 24), filter: s.filter.slice(0, 24), zoom: s.zoom, overflow: s.overflow } })(),
          bodyStyle: (() => { const s = doc.defaultView.getComputedStyle(doc.body); return { transform: s.transform.slice(0, 24), filter: s.filter.slice(0, 24), zoom: s.zoom, opacity: s.opacity, overflow: s.overflow, background: s.backgroundColor } })(),
          bodyInfo,
          bodyChildren: Array.from(doc.body?.children || []).map((el) => `${el.tagName.toLowerCase()}${el.id ? `#${el.id}` : ''}`),
          testFrameMain: (() => {
            try {
              const mainWin = Zotero.getMainWindow()
              const test = mainWin?.document?.getElementById('dsh-zr-testframe-main')
              if (!test) return null
              const tdoc = test.contentDocument
              return {
                src: String(test.getAttribute('src') || '').slice(0, 80),
                contentUrl: String(tdoc?.URL || ''),
                ready: tdoc?.readyState || null,
                bodyText: String(tdoc?.body?.textContent || '').slice(0, 80),
              }
            }
            catch (e) { return { error: String(e) } }
          })(),
          testFrame: (() => {
            try {
              const test = doc.getElementById('dsh-zr-testframe')
              if (!test) return null
              const tdoc = test.contentDocument
              return {
                src: String(test.getAttribute('src') || '').slice(0, 80),
                contentUrl: String(tdoc?.URL || ''),
                ready: tdoc?.readyState || null,
                bodyText: String(tdoc?.body?.textContent || '').slice(0, 80),
                rect: (() => { const r = test.getBoundingClientRect(); return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) } })(),
              }
            }
            catch (e) { return { error: String(e) } }
          })(),
        }
      },
    }
    for (const [name, handler] of Object.entries(definitions)) {
      defineEndpoint(`/dsh-zotero-reader/${name}`, handler, { auth: true })
    }
    // The bundle probes this unauthenticated route to discover the port/token.
    defineEndpoint('/dsh-zotero-reader/hello', async () => ({ plugin: 'dsh-zotero-reader' }), { auth: false })
  }

  function unregisterEndpoints() {
    for (const path of endpointPaths.splice(0)) {
      try {
        delete Zotero.Server.Endpoints[path]
      }
      catch (e) { /* ignore */ }
    }
  }

  // --- hooks -----------------------------------------------------------------

  async function onStartup() {
    try {
      pluginID = globalThis.__dshzrPluginID || pluginID
    }
    catch (e) { /* ignore */ }
    await ensureToken()
    await registerEndpoints()
    registerToolbar()
    registerNotifier()
    integrateAllReaders()
    scheduleToolbarEnsure()
    Zotero.debug('[dsh-zotero-reader] started')
  }

  async function onMainWindowLoad(win) {
    try {
      win.addEventListener('unload', () => DSHZoteroPane.destroy(win), { once: true })
    }
    catch (e) { /* ignore */ }
  }

  async function onMainWindowUnload(win) {
    DSHZoteroPane.destroy(win)
  }

  async function onShutdown() {
    unregisterToolbar()
    unregisterNotifier()
    unregisterEndpoints()
    DSHZoteroPane.destroyAll()
    closeAskDialog(Zotero.getMainWindow())
    selectionByTab.clear()
    Zotero.debug('[dsh-zotero-reader] stopped')
  }

  return {
    hooks: { onStartup, onMainWindowLoad, onMainWindowUnload, onShutdown },
    insertLastAnswerAsAnnotation,
    // exposed for debugging from the Zotero debug console:
    _internal: {
      ensureToken, tokenPath, hostInfoPath, dshRequest, openSidebar,
      readerPayload, focusedReader, sendAsk, openAskDialog,
      insertLastAnswerAsAnnotation, sessionIdFromPane, zoteroPluginJson,
      pane: DSHZoteroPane,
    },
  }
})()

// Expose on the Zotero global: bootstrap.js (a different sandbox) and the
// debug console both reach the plugin through Zotero.DSHZotero.
if (typeof Zotero !== 'undefined') Zotero.DSHZotero = DSHZotero

if (typeof module !== 'undefined' && module.exports) module.exports = DSHZotero
