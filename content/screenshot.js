// Screenshot questions: drag a rectangle over the PDF, crop it from the
// already-rendered page canvases and hand back a PNG data URL.
//
// Cropping from `PDFViewerApplication.pdfViewer` avoids re-rasterizing the PDF
// and keeps the result pixel-identical to what the user sees (zoom included).

var DSHZoteroScreenshot = (function () {
  'use strict'

  // The wrapper (resource://zotero/reader/reader.html) also exposes
  // PDFViewerApplication, but the painted canvas + text layer live in the nested
  // pdf/web/viewer.html document. Overlays must go there to receive mouse input,
  // and only there do client coordinates match the page div rects used for crop.
  function frameWindow(reader) {
    const raw = reader?._iframeWindow
    const wrapper = raw?.wrappedJSObject ?? raw ?? null
    if (!wrapper) return null
    try {
      for (const frame of wrapper.document?.querySelectorAll?.('iframe, frame') || []) {
        let child = null
        try {
          child = frame.contentWindow
        }
        catch (e) {
          child = null
        }
        try {
          if (child?.document?.getElementById('viewerContainer')) return child
        }
        catch (e) { /* ignore */ }
      }
    }
    catch (e) { /* ignore */ }
    return wrapper
  }

  function viewRect(element) {
    const rect = element.getBoundingClientRect()
    return { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom, width: rect.width, height: rect.height }
  }

  function intersect(a, b) {
    const left = Math.max(a.left, b.left)
    const top = Math.max(a.top, b.top)
    const right = Math.min(a.right, b.right)
    const bottom = Math.min(a.bottom, b.bottom)
    if (right - left < 1 || bottom - top < 1) return null
    return { left, top, right, bottom, width: right - left, height: bottom - top }
  }

  function pageViews(app) {
    const pages = []
    try {
      const total = Number(app?.pdfDocument?.numPages) || 0
      for (let i = 0; i < total; i += 1) {
        const view = app.pdfViewer.getPageView(i)
        if (view?.div && view?.canvas) pages.push({ index: i, view, rect: viewRect(view.div) })
      }
    }
    catch (e) {
      Zotero.debug(`[dsh-zotero-reader] pageViews failed: ${e}`)
    }
    return pages
  }

  /**
   * Crop `rect` (client coordinates inside the viewer) out of the page canvases.
   * @returns {string|null} PNG data URL
   */
  function cropRegion(reader, rect) {
    const app = DSHZoteroText.pdfApp(reader)
    if (!app) return null
    const doc = frameWindow(reader)?.document
    if (!doc) return null

    const parts = []
    for (const page of pageViews(app)) {
      const overlap = intersect(rect, page.rect)
      if (!overlap) continue
      const canvas = page.view.canvas
      const scaleX = canvas.width / page.rect.width
      const scaleY = canvas.height / page.rect.height
      const sx = Math.max(0, Math.floor((overlap.left - page.rect.left) * scaleX))
      const sy = Math.max(0, Math.floor((overlap.top - page.rect.top) * scaleY))
      const sw = Math.min(canvas.width - sx, Math.ceil(overlap.width * scaleX))
      const sh = Math.min(canvas.height - sy, Math.ceil(overlap.height * scaleY))
      if (sw <= 0 || sh <= 0) continue
      parts.push({ page: page.index, canvas, sx, sy, sw, sh })
    }
    if (!parts.length) return null

    const maxWidth = Math.max(...parts.map((part) => part.sw))
    const totalHeight = parts.reduce((sum, part) => sum + part.sh, 0)

    const out = doc.createElement('canvas')
    out.width = maxWidth
    out.height = totalHeight
    const context = out.getContext('2d')
    context.fillStyle = '#ffffff'
    context.fillRect(0, 0, out.width, out.height)

    let y = 0
    for (const part of parts) {
      context.drawImage(part.canvas, part.sx, part.sy, part.sw, part.sh, 0, y, part.sw, part.sh)
      y += part.sh
    }
    try {
      return out.toDataURL('image/png')
    }
    catch (e) {
      Zotero.debug(`[dsh-zotero-reader] toDataURL failed: ${e}`)
      return null
    }
  }

  /**
   * Crop the current text selection's bounding box (the "screenshot" shortcut).
   * @param {object} reader
   * @param {?{rects?: Array, at?: number}} preset cached geometry, used because
   *   right-clicking clears the live selection before the menu command runs
   */
  function captureSelection(reader, preset = null) {
    const win = frameWindow(reader)
    if (!win) return null
    let rects = []
    try {
      const selection = win.getSelection?.()
      if (selection && !selection.isCollapsed && selection.rangeCount) {
        rects = Array.from(selection.getRangeAt(0).getClientRects())
          .filter((r) => r.width > 1 && r.height > 1)
      }
    }
    catch (e) {
      rects = []
    }
    if (!rects.length && preset?.rects?.length && Date.now() - Number(preset.at || 0) < 120000) {
      rects = preset.rects
    }
    if (!rects.length) return null
    const rect = {
      left: Math.min(...rects.map((r) => r.left)),
      top: Math.min(...rects.map((r) => r.top)),
      right: Math.max(...rects.map((r) => r.right)),
      bottom: Math.max(...rects.map((r) => r.bottom)),
    }
    rect.width = rect.right - rect.left
    rect.height = rect.bottom - rect.top
    return cropRegion(reader, rect)
  }

  /**
   * Let the user drag a rectangle over the page.
   * @param {object} reader
   * @param {{onDone?: (dataUrl: string, rect: object) => void, onCancel?: () => void}} handlers
   */
  function startRegionCapture(reader, handlers = {}) {
    const win = frameWindow(reader)
    const doc = win?.document
    if (!win || !doc) return false

    const overlay = doc.createElement('div')
    overlay.setAttribute('data-dsh-zr-overlay', '1')
    overlay.style.cssText = [
      'position:fixed', 'inset:0', 'z-index:2147483647', 'cursor:crosshair',
      'background:rgba(15,23,42,0.18)', 'user-select:none',
    ].join(';')

    const marquee = doc.createElement('div')
    marquee.style.cssText = [
      'position:fixed', 'border:2px solid #2563eb', 'background:rgba(37,99,235,0.12)',
      'box-shadow:0 0 0 9999px rgba(15,23,42,0.12)', 'pointer-events:none', 'display:none',
      'z-index:2147483647',
    ].join(';')

    const hint = doc.createElement('div')
    hint.textContent = '拖动鼠标框选要提问的区域 · Esc 取消'
    hint.style.cssText = [
      'position:fixed', 'left:50%', 'top:18px', 'transform:translateX(-50%)',
      'background:#111827', 'color:#f9fafb', 'font:13px/1.5 system-ui,sans-serif',
      'padding:6px 12px', 'border-radius:999px', 'box-shadow:0 4px 14px rgba(0,0,0,0.35)',
      'z-index:2147483647', 'pointer-events:none',
    ].join(';')

    doc.documentElement.appendChild(overlay)
    doc.documentElement.appendChild(marquee)
    doc.documentElement.appendChild(hint)

    let start = null
    let current = null
    let finished = false
    const debug = { down: 0, moves: 0, up: 0, doc: doc.URL || '', at: Date.now() }
    DSHZoteroScreenshot.lastCapture = debug

    function cleanup() {
      overlay.remove()
      marquee.remove()
      hint.remove()
      win.removeEventListener('keydown', onKey, true)
    }

    function draw() {
      if (!start || !current) return
      const left = Math.min(start.x, current.x)
      const top = Math.min(start.y, current.y)
      marquee.style.display = 'block'
      marquee.style.left = `${left}px`
      marquee.style.top = `${top}px`
      marquee.style.width = `${Math.abs(current.x - start.x)}px`
      marquee.style.height = `${Math.abs(current.y - start.y)}px`
    }

    function finish(cancelled) {
      if (finished) return
      finished = true
      const rect = start && current
        ? {
            left: Math.min(start.x, current.x),
            top: Math.min(start.y, current.y),
            right: Math.max(start.x, current.x),
            bottom: Math.max(start.y, current.y),
          }
        : null
      cleanup()
      if (cancelled || !rect || rect.right - rect.left < 8 || rect.bottom - rect.top < 8) {
        handlers.onCancel?.()
        return
      }
      const dataUrl = cropRegion(reader, rect)
      if (!dataUrl) {
        handlers.onCancel?.()
        return
      }
      handlers.onDone?.(dataUrl, rect)
    }

    function onKey(event) {
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        finish(true)
      }
    }

    overlay.addEventListener('mousedown', (event) => {
      if (event.button !== 0) {
        finish(true)
        return
      }
      debug.down += 1
      event.preventDefault()
      event.stopPropagation()
      start = { x: event.clientX, y: event.clientY }
      current = { ...start }
      draw()
    })
    overlay.addEventListener('mousemove', (event) => {
      debug.moves += 1
      if (!start) return
      current = { x: event.clientX, y: event.clientY }
      draw()
    })
    overlay.addEventListener('mouseup', (event) => {
      debug.up += 1
      debug.end = { x: event.clientX, y: event.clientY }
      if (!start) return
      event.preventDefault()
      event.stopPropagation()
      current = { x: event.clientX, y: event.clientY }
      finish(false)
    })
    overlay.addEventListener('contextmenu', (event) => {
      event.preventDefault()
      finish(true)
    })
    win.addEventListener('keydown', onKey, true)
    return true
  }

  return { cropRegion, captureSelection, startRegionCapture }
})()

if (typeof module !== 'undefined' && module.exports) module.exports = DSHZoteroScreenshot
