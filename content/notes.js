// Item note read/write. Markdown in, HTML out, LaTeX kept literal (`$$…$$`).

var DSHZoteroNotes = (function () {
  'use strict'

  const MAX_NOTE_CHARS = 400000

  function noteTitle(note) {
    try {
      const title = note.getNoteTitle?.()
      if (title) return String(title).trim().slice(0, 160)
    }
    catch (e) { /* ignore */ }
    try {
      const text = DSHZoteroMarkdown.htmlToText(note.getNote())
      const firstLine = text.split('\n').map((line) => line.trim()).find(Boolean) || ''
      return firstLine.replace(/^#+\s*/, '').slice(0, 160)
    }
    catch (e) {
      return ''
    }
  }

  function describe(note) {
    return {
      key: note.key,
      itemID: note.id,
      parentKey: note.parentKey || '',
      title: noteTitle(note),
      dateModified: (() => {
        try {
          return note.dateModified || ''
        }
        catch (e) {
          return ''
        }
      })(),
      chars: (() => {
        try {
          return String(note.getNote() || '').length
        }
        catch (e) {
          return 0
        }
      })(),
    }
  }

  async function list(itemValue) {
    const item = await DSHZoteroItems.resolve(itemValue)
    if (!item) throw new Error(`找不到条目：${itemValue}`)
    let ids = []
    try {
      ids = item.getNotes()
    }
    catch (e) {
      ids = []
    }
    const notes = []
    for (const id of ids) {
      const note = Zotero.Items.get(id)
      if (note) notes.push(describe(note))
    }
    notes.sort((a, b) => String(b.dateModified).localeCompare(String(a.dateModified)))
    return { itemKey: item.key, itemTitle: item.getField?.('title') || '', count: notes.length, notes }
  }

  async function read(noteValue, itemValue) {
    let note = null
    if (noteValue) note = await DSHZoteroItems.resolve(noteValue)
    if (!note && itemValue) {
      const item = await DSHZoteroItems.resolve(itemValue)
      const ids = item ? item.getNotes() : []
      if (ids.length) note = Zotero.Items.get(ids[0])
    }
    if (!note || !DSHZoteroItems.isNote(note)) {
      throw new Error(`找不到笔记：${noteValue || itemValue || '(空)'}`)
    }
    const html = String(note.getNote() || '')
    return {
      key: note.key,
      itemID: note.id,
      title: noteTitle(note),
      html,
      text: DSHZoteroMarkdown.htmlToText(html),
      chars: html.length,
    }
  }

  async function write({ itemKey, noteKey, markdown, mode = 'replace', title = '' } = {}) {
    const markdownText = String(markdown ?? '')
    if (!markdownText.trim()) throw new Error('markdown 内容为空')
    if (markdownText.length > MAX_NOTE_CHARS) throw new Error('笔记内容过长')

    let note = null
    if (noteKey) note = await DSHZoteroItems.resolve(noteKey)
    if (note && !DSHZoteroItems.isNote(note)) throw new Error(`${noteKey} 不是笔记条目`)

    let parent = null
    if (note) {
      parent = Zotero.Items.get(note.parentID)
    }
    else {
      parent = await DSHZoteroItems.resolve(itemKey)
      if (!parent) throw new Error(`找不到条目：${itemKey}`)
      if (DSHZoteroItems.isNote(parent)) throw new Error('笔记不能嵌套笔记，请选择文献条目')
    }

    const heading = title ? `# ${String(title).trim()}\n\n` : ''
    // Inline `![](path)` / `![](zotero:KEY)` images so notes keep the picture.
    const expanded = await DSHZoteroMarkdown.expandImages(`${heading}${markdownText}`)
    // One block per line: Better Notes builds its outline from newline-split
    // HTML and only recognises headings that start a line.
    let html = DSHZoteroMarkdown.normalizeBlockLines(
      DSHZoteroMarkdown.markdownToHtml(expanded.markdown),
    )

    if (note && mode === 'append') {
      const existing = DSHZoteroMarkdown.normalizeBlockLines(String(note.getNote() || ''))
      html = `${existing}\n<hr/>\n${html}`
    }

    if (!note) {
      note = new Zotero.Item('note')
      note.libraryID = parent.libraryID
      note.parentID = parent.id
      try {
        note.parentKey = parent.key
      }
      catch (e) { /* ignore */ }
    }
    note.setNote(html)
    await note.saveTx()

    return {
      ok: true,
      created: !noteKey,
      note: describe(note),
      parentKey: parent?.key || note.parentKey || '',
      parentTitle: parent?.getField?.('title') || '',
      mode: noteKey ? mode : 'create',
      chars: html.length,
      images: expanded.images,
      missingImages: expanded.failed,
    }
  }

  async function remove(noteValue) {
    const note = await DSHZoteroItems.resolve(noteValue)
    if (!note || !DSHZoteroItems.isNote(note)) throw new Error(`找不到笔记：${noteValue}`)
    const meta = describe(note)
    await note.eraseTx()
    return { ok: true, deleted: meta }
  }

  /**
   * Repair notes written by older plugin versions: Zotero-native math nodes
   * (`pre.math` / `span.math` with a single delimiter pair) plus heading levels
   * that start at h1 so outline tooling can build a proper tree.
   */
  async function repairMath(noteValue) {
    const note = await DSHZoteroItems.resolve(noteValue)
    if (!note || !DSHZoteroItems.isNote(note)) throw new Error(`找不到笔记：${noteValue}`)
    const before = String(note.getNote() || '')
    const after = DSHZoteroMarkdown.normalizeBlockLines(
      DSHZoteroMarkdown.normalizeHeadingLevels(
        DSHZoteroMarkdown.normalizeMathHtml(before),
      ),
    )
    if (after === before) {
      return { ok: true, changed: false, note: describe(note) }
    }
    note.setNote(after)
    await note.saveTx()
    return {
      ok: true,
      changed: true,
      note: describe(note),
      before: before.length,
      after: after.length,
      headings: {
        before: (before.match(/<h[1-6][\s>]/gi) || []).length,
        after: (after.match(/<h[1-6][\s>]/gi) || []).length,
      },
      lines: {
        before: before.split('\n').length,
        after: after.split('\n').length,
      },
    }
  }

  return { list, read, write, remove, repairMath, describe }
})()

if (typeof module !== 'undefined' && module.exports) module.exports = DSHZoteroNotes
