// Item lookup + metadata shaping for the local HTTP API.

var DSHZoteroItems = (function () {
  'use strict'

  function isNumeric(value) {
    return /^\d+$/.test(String(value ?? ''))
  }

  async function byKey(key) {
    const needle = String(key ?? '').trim()
    if (!needle) return null
    try {
      const row = await Zotero.DB.rowQueryAsync(
        'SELECT itemID FROM items WHERE key=?',
        [needle],
      )
      if (row?.itemID) return Zotero.Items.get(row.itemID)
    }
    catch (e) {
      Zotero.debug(`[dsh-zotero-reader] byKey failed: ${e}`)
    }
    return null
  }

  /** Accept an item key, an itemID, or a Zotero.Item. */
  async function resolve(value) {
    if (!value) return null
    if (typeof value === 'object' && typeof value.getField === 'function') return value
    if (typeof value === 'number' || isNumeric(value)) {
      const item = Zotero.Items.get(Number(value))
      if (item) return item
    }
    return byKey(value)
  }

  function creatorsOf(item) {
    const creators = []
    try {
      for (const creator of item.getCreators()) {
        const name = creator.name
          || [creator.firstName, creator.lastName].filter(Boolean).join(' ')
        if (name) creators.push(String(name).trim())
      }
    }
    catch (e) { /* ignore */ }
    return creators
  }

  function yearOf(item) {
    try {
      const match = /\b(1[5-9]\d{2}|20\d{2})\b/.exec(String(item.getField('date') || ''))
      return match ? match[1] : ''
    }
    catch (e) {
      return ''
    }
  }

  function field(item, name) {
    try {
      return item.getField(name) || ''
    }
    catch (e) {
      return ''
    }
  }

  /** Attachments carry the PDF; metadata lives on the owning item. */
  function parentOf(item) {
    try {
      if (item?.isAttachment?.() && item.parentItemID) {
        const parent = Zotero.Items.get(item.parentItemID)
        if (parent) return parent
      }
    }
    catch (e) { /* ignore */ }
    return item
  }

  async function meta(item) {
    const target = parentOf(item)
    const ownKey = item?.key || ''
    const attachments = []
    try {
      for (const attachmentID of target.getAttachments()) {
        const attachment = Zotero.Items.get(attachmentID)
        if (!attachment) continue
        attachments.push({
          key: attachment.key,
          itemID: attachment.id,
          title: field(attachment, 'title'),
          contentType: attachment.attachmentContentType || '',
          isPdf: attachment.attachmentContentType === 'application/pdf',
        })
      }
    }
    catch (e) { /* ignore */ }

    let noteCount = 0
    try {
      noteCount = target.getNotes().length
    }
    catch (e) { /* ignore */ }

    return {
      key: target.key,
      itemID: target.id,
      libraryID: target.libraryID,
      itemType: Zotero.ItemTypes.getName(target.itemTypeID),
      title: field(target, 'title'),
      creators: creatorsOf(target),
      year: yearOf(target),
      date: field(target, 'date'),
      doi: field(target, 'DOI'),
      url: field(target, 'url'),
      publicationTitle: field(target, 'publicationTitle') || field(target, 'proceedingsTitle') || field(target, 'bookTitle'),
      abstract: field(target, 'abstractNote'),
      attachments,
      noteCount,
      bestAttachmentKey: bestPdf(target)?.key || (target !== item ? ownKey : ''),
    }
  }

  function bestPdf(item) {
    try {
      for (const attachmentID of item.getAttachments()) {
        const attachment = Zotero.Items.get(attachmentID)
        if (!attachment) continue
        if (attachment.attachmentContentType !== 'application/pdf') continue
        if (!attachment.isFileAttachment()) continue
        return attachment
      }
    }
    catch (e) { /* ignore */ }
    return null
  }

  function isNote(item) {
    return item?.isNote?.() === true
  }

  return { resolve, byKey, meta, parentOf, bestPdf, isNote, creatorsOf, yearOf }
})()

if (typeof module !== 'undefined' && module.exports) module.exports = DSHZoteroItems
