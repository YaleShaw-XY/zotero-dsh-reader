// PDF text + selection helpers (privileged chrome side).
//
// Everything here leans on the PDF.js viewer instance that Zotero already has
// inside the reader iframe: no re-extraction, no extra worker for the visible
// page. Remote (never-opened) attachments fall back to Zotero's PDFWorker.

var DSHZoteroText = (function () {
  'use strict'

  const PAGE_CACHE = new Map() // `${attachmentKey}:${page|all}` -> text
  const FULL_CACHE = new Map() // attachmentKey -> { text, pages, totalPages, at }
  const CACHE_TTL = 5 * 60 * 1000
  const MAX_FULL_CHARS = 400000

  // The reader iframe (resource://zotero/reader/reader.html) only wraps the real
  // PDF.js viewer in a nested iframe (pdf/web/viewer.html). Selections, page
  // numbers and PDFViewerApplication all live in that inner window, so drill in.
  function isViewerWindow(win) {
    try {
      if (!win) return false
      if (win.PDFViewerApplication?.pdfViewer) return true
      const doc = win.document
      return Boolean(doc?.getElementById('viewerContainer') || doc?.querySelector?.('.page canvas'))
    }
    catch (e) {
      return false
    }
  }

  function drillDown(win, depth) {
    if (!win || depth > 3) return null
    if (isViewerWindow(win)) return win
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
      const found = drillDown(child, depth + 1)
      if (found) return found
    }
    return null
  }

  function frameWindow(reader) {
    const win = reader?._iframeWindow
    const wrapper = win?.wrappedJSObject ?? win ?? null
    if (!wrapper) return null
    return drillDown(wrapper, 0) || wrapper
  }

  function pdfApp(reader) {
    const win = frameWindow(reader)
    try {
      return win?.PDFViewerApplication ?? null
    }
    catch (e) {
      return null
    }
  }

  function currentPageNumber(reader) {
    const app = pdfApp(reader)
    return Number(app?.pdfViewer?.currentPageNumber) || 1
  }

  function pageCount(reader) {
    const app = pdfApp(reader)
    return Number(app?.pdfDocument?.numPages) || 0
  }

  function pageLabel(reader, page) {
    const app = pdfApp(reader)
    try {
      return app?.pdfViewer?.getPageView(page - 1)?.pageLabel || String(page)
    }
    catch (e) {
      return String(page)
    }
  }

  function normalizeChars(text) {
    return String(text ?? '')
      .replace(/[\u00ad\u200b-\u200d\ufeff]/g, '')
      .replace(/\s+/g, ' ')
      .trim()
  }

  function withIndexMap(text) {
    const src = String(text ?? '')
    const chars = []
    const map = []
    let lastWasSpace = false
    for (let i = 0; i < src.length; i += 1) {
      const ch = src[i]
      if (/[\u00ad\u200b-\u200d\ufeff]/.test(ch)) continue
      if (/\s/.test(ch)) {
        if (chars.length === 0 || lastWasSpace) continue
        chars.push(' ')
        map.push(i)
        lastWasSpace = true
        continue
      }
      chars.push(ch)
      map.push(i)
      lastWasSpace = false
    }
    while (chars.length && chars[chars.length - 1] === ' ') {
      chars.pop()
      map.pop()
    }
    return { text: chars.join(''), map }
  }

  /**
   * Find `quote` inside `text` (whitespace-insensitive) and return the text
   * immediately before/after it.
   */
  function locateQuote(text, quote, radius = 240) {
    const hay = normalizeChars(text)
    const needle = normalizeChars(quote)
    if (!hay || !needle) return { found: false, before: '', after: '', offset: -1 }

    const candidates = [needle]
    if (needle.length > 60) {
      candidates.push(needle.slice(0, 60))
      candidates.push(needle.slice(0, 40))
      candidates.push(needle.slice(-40))
    }
    for (const candidate of candidates) {
      const index = hay.indexOf(candidate)
      if (index !== -1) {
        return {
          found: true,
          offset: index,
          before: hay.slice(Math.max(0, index - radius), index).trim(),
          after: hay.slice(index + candidate.length, index + candidate.length + radius).trim(),
        }
      }
    }
    // Page text and selection can differ by hyphenation/ligatures: fall back to
    // a word overlap search on the first few words.
    const words = needle.split(' ').filter((word) => word.length > 2).slice(0, 6)
    if (words.length >= 3) {
      const loose = words.join(' ').slice(0, 40)
      const index = hay.indexOf(loose)
      if (index !== -1) {
        return {
          found: true,
          offset: index,
          before: hay.slice(Math.max(0, index - radius), index).trim(),
          after: hay.slice(index + loose.length, index + loose.length + radius).trim(),
        }
      }
    }
    return { found: false, before: '', after: '', offset: -1 }
  }

  function itemsToText(items) {
    const lines = []
    let line = ''
    for (const item of items) {
      if (typeof item.str !== 'string') continue
      const hasEOL = item.hasEOL
      line += item.str
      if (hasEOL) {
        lines.push(line.replace(/\s+$/, ''))
        line = ''
      }
    }
    if (line.trim()) lines.push(line.trim())
    return lines.join('\n').replace(/\n{3,}/g, '\n\n')
  }

  async function pageText(reader, pageNumber) {
    const key = `page:${reader?.itemID}:${pageNumber}`
    const cached = PAGE_CACHE.get(key)
    if (cached && Date.now() - cached.at < CACHE_TTL) return cached.text
    if (!pageNumber) return ''

    // Preferred: the open viewer's own page proxy (fast, exact).
    const app = pdfApp(reader)
    if (app?.pdfDocument && typeof app.pdfDocument.getPage === 'function') {
      try {
        const page = await app.pdfDocument.getPage(pageNumber)
        if (typeof page?.getTextContent === 'function') {
          const content = await page.getTextContent()
          const text = itemsToText(content.items)
          PAGE_CACHE.set(key, { text, at: Date.now() })
          return text
        }
      }
      catch (e) {
        Zotero.debug(`[dsh-zotero-reader] viewer pageText failed: ${e}`)
      }
    }

    // Zotero ships a pdf.js build whose page proxy has no getTextContent(), so
    // fall back to the PDF worker's full-text extraction: Zotero separates pages
    // with a form feed, which gives us a reliable page offset.
    const itemID = Number(reader?.itemID) || 0
    if (!itemID) return ''
    try {
      const full = await fullText_forItem(itemID, 0)
      const text = splitPages(full.text)[pageNumber - 1] || ''
      PAGE_CACHE.set(key, { text, at: Date.now() })
      return text
    }
    catch (e) {
      Zotero.debug(`[dsh-zotero-reader] worker pageText failed: ${e}`)
      return ''
    }
  }

  function splitPages(text) {
    return String(text || '').split('\f')
  }

  /** Text of the attachment via Zotero's PDF worker (whole document). */
  async function fullText_forItem(itemID, maxPages = 0) {
    const item = Zotero.Items.get(itemID)
    if (!item) return { text: '', pages: 0, totalPages: 0 }
    const key = `${item.key}:${maxPages || 'all'}`
    const cached = FULL_CACHE.get(key)
    if (cached && Date.now() - cached.at < CACHE_TTL) return cached

    let result = { text: '', pages: 0, totalPages: 0 }
    try {
      if (typeof Zotero.PDFWorker?.getFullText === 'function') {
        const out = await Zotero.PDFWorker.getFullText(itemID, maxPages)
        result = {
          text: String(out?.text || ''),
          pages: Number(out?.extractedPages) || 0,
          totalPages: Number(out?.totalPages) || 0,
        }
      }
    }
    catch (e) {
      Zotero.debug(`[dsh-zotero-reader] getFullText failed: ${e}`)
    }
    if (result.text.length > MAX_FULL_CHARS) {
      result.text = result.text.slice(0, MAX_FULL_CHARS)
    }
    result.at = Date.now()
    FULL_CACHE.set(key, result)
    return result
  }

  function clearCache() {
    PAGE_CACHE.clear()
    FULL_CACHE.clear()
  }

  return {
    frameWindow,
    pdfApp,
    currentPageNumber,
    pageCount,
    pageLabel,
    pageText,
    fullText_forItem,
    locateQuote,
    normalizeChars,
    clearCache,
  }
})()

if (typeof module !== 'undefined' && module.exports) module.exports = DSHZoteroText
