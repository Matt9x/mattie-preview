import { readFile } from 'node:fs/promises'
import path from 'node:path'

const chunkLength = 820
const chunkOverlap = 96
let pdfPackage

class LocalPdfDataFactory {
  async fetch({ filename }) {
    if (!/^[A-Za-z0-9-]+\.(?:bcmap|pfb|ttf)$/.test(filename)) {
      throw new Error('A PDF resource was unavailable locally.')
    }
    pdfPackage ??= import.meta.resolve('pdfjs-dist/package.json')
    const directory = filename.endsWith('.bcmap') ? 'cmaps' : 'standard_fonts'
    return readFile(new URL(`./${directory}/${filename}`, pdfPackage))
  }
}

function* splitText(text) {
  let start = 0
  while (start < text.length) {
    while (/\s/.test(text.charAt(start))) start++
    let end = Math.min(start + chunkLength, text.length)
    if (end < text.length) {
      const min = start + 600
      const lineBreak = text.lastIndexOf('\n', end)
      const space = text.lastIndexOf(' ', end)
      if (lineBreak > min) end = lineBreak
      else if (space > min) end = space
      else if (/[\uDC00-\uDFFF]/.test(text.charAt(end))) end--
    }
    const part = text.slice(start, end).trimEnd()
    if (part) yield { text:part, start }
    if (end === text.length) break
    const boundary = text.indexOf('\n', end - chunkOverlap)
    start = boundary >= 0 && boundary < end ? boundary + 1 : end - chunkOverlap
    if (/[\uDC00-\uDFFF]/.test(text.charAt(start))) start--
  }
}

export function chunkMarkdown(markdown, filePath) {
  const fileName = path.basename(filePath)
  const chunks = []
  const headings = []
  let lines = []
  let headingLine = 0
  let firstLine = 1
  let fence
  function flush() {
    const sectionTitle = headings.at(-1)?.title ?? 'Document'
    const sectionPath = headings.map(item => item.title).join(' / ')
    const text = lines.join('\n')
    let offset = 0
    let lineStart = firstLine
    let firstChunk = true
    for (const part of splitText(text)) {
      while (offset < part.start) if (text[offset++] === '\n') lineStart++
      chunks.push({ filePath, fileName, text:part.text, sectionTitle, sectionPath,
        lineStart:firstChunk && headingLine ? headingLine : lineStart, citation:fileName + ' § ' + sectionTitle })
      firstChunk = false
    }
    lines = []
  }
  for (const [offset, line] of markdown.replace(/^\uFEFF/, '').split(/\r\n?|\n/).entries()) {
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line)
    if (fence) {
      lines.push(line)
      if (marker?.[1][0] === fence[0] && marker[1].length >= fence.length && !marker[2].trim()) fence = undefined
      continue
    }
    if (marker) fence = marker[1]
    const heading = !fence && /^ {0,3}(#{1,6})[ \t]+(.+?)\s*$/.exec(line)
    if (!heading) {
      lines.push(line)
      continue
    }
    flush()
    const level = heading[1].length
    while (headings.at(-1)?.level >= level) headings.pop()
    headings.push({ level, title:heading[2].replace(/[ \t]+#+$/, '').trim() })
    headingLine = offset + 1
    firstLine = offset + 2
  }
  flush()
  return chunks
}

export async function extractPdf(bytes, filePath) {
  const fileName = path.basename(filePath)
  const { getResolvedPDFJS } = await import('unpdf')
  const { getDocument, VerbosityLevel } = await getResolvedPDFJS()
  const task = getDocument({ data:new Uint8Array(bytes), disableWorker:true, useWorkerFetch:false,
    BinaryDataFactory:LocalPdfDataFactory, cMapPacked:true, useSystemFonts:false, useWasm:false, isEvalSupported:false,
    stopAtErrors:true, disableFontFace:true, verbosity:VerbosityLevel.ERRORS })
  try {
    const document = await task.promise
    const chunks = []
    if (document.numPages > 2000) throw new Error('PDF exceeds the 2,000-page text extraction limit.')
    for (let page = 1; page <= document.numPages; page++) {
      const pdfPage = await document.getPage(page)
      try {
        const { items } = await pdfPage.getTextContent()
        const text = items.filter(item => typeof item.str === 'string')
          .map(item => item.str + (item.hasEOL ? '\n' : '')).join('')
        for (const part of splitText(text)) {
          chunks.push({ filePath, fileName, page, text:part.text, citation:fileName + ' · p.' + page })
        }
      } finally { pdfPage.cleanup() }
    }
    return chunks
  } finally { await task.destroy() }
}
