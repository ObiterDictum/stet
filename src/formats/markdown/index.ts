import {
  DocumentFormatError,
  type DocumentFormat,
  type TrackedDocument,
  type TrackedParagraph,
} from '../../model'

type MarkdownStyle =
  | 'heading1'
  | 'heading2'
  | 'heading3'
  | 'heading4'
  | 'heading5'
  | 'heading6'
  | 'list'
  | 'code'

function formatSignature(style: MarkdownStyle | undefined): string {
  return JSON.stringify([style ?? null])
}

function matchHeading(line: string): { level: number; text: string } | null {
  const match = /^ {0,3}(#{1,6})(?:[ \t]+(.*?))?[ \t]*$/u.exec(line)
  if (!match) return null
  const markers = match[1] ?? '#'
  const rawText = match[2] ?? ''
  const text = rawText.replace(/[ \t]+#+[ \t]*$/u, '').trim()
  return { level: markers.length, text }
}

function matchFence(
  line: string,
): { character: string; length: number } | null {
  const match = /^ {0,3}(`{3,}|~{3,})/u.exec(line)
  if (!match) return null
  const markers = match[1] ?? ''
  const character = markers[0] ?? '`'
  const rest = line.slice(match[0].length)
  if (character === '`' && rest.includes('`')) return null
  return { character, length: markers.length }
}

function isClosingFence(
  line: string,
  fence: { character: string; length: number },
): boolean {
  const trimmed = line.trim()
  if (trimmed.length < fence.length) return false
  for (const character of trimmed) {
    if (character !== fence.character) return false
  }
  return true
}

function matchListItem(line: string): string | null {
  const match = /^[ \t]*(?:[-*+]|\d+\.)[ \t]+(.*)$/u.exec(line)
  if (!match) return null
  return (match[1] ?? '').trim()
}

/**
 * Parses Markdown into the neutral tracker model. Each blank-line-separated
 * block becomes a paragraph, with headings, list items, and fenced code blocks
 * parsed as their own styled paragraphs.
 */
export function parseMarkdown(source: string): TrackedDocument {
  const normalized = source.replace(/^\uFEFF/u, '').replace(/\r\n?/gu, '\n')
  const lines = normalized.split('\n')
  const paragraphs: TrackedParagraph[] = []

  const pushParagraph = (text: string, style?: MarkdownStyle) => {
    paragraphs.push({
      text,
      ...(style === undefined ? {} : { style }),
      formatSignature: formatSignature(style),
    })
  }

  let buffer: string[] = []
  const flushBuffer = () => {
    if (buffer.length === 0) return
    const text = buffer.join('\n').trim()
    buffer = []
    if (text.length > 0) pushParagraph(text)
  }

  let index = 0
  while (index < lines.length) {
    const line = lines[index] ?? ''
    const fence = matchFence(line)
    if (fence !== null) {
      flushBuffer()
      index += 1
      const codeLines: string[] = []
      while (index < lines.length) {
        const candidate = lines[index] ?? ''
        if (isClosingFence(candidate, fence)) {
          index += 1
          break
        }
        codeLines.push(candidate)
        index += 1
      }
      pushParagraph(codeLines.join('\n'), 'code')
      continue
    }

    if (line.trim().length === 0) {
      flushBuffer()
      index += 1
      continue
    }

    const heading = matchHeading(line)
    if (heading !== null) {
      flushBuffer()
      pushParagraph(
        heading.text,
        `heading${String(heading.level)}` as MarkdownStyle,
      )
      index += 1
      continue
    }

    const listItem = matchListItem(line)
    if (listItem !== null) {
      flushBuffer()
      pushParagraph(listItem, 'list')
      index += 1
      continue
    }

    buffer.push(line)
    index += 1
  }
  flushBuffer()

  return {
    stories: [
      {
        id: 'body',
        kind: 'document',
        paragraphs,
        tables: [],
      },
    ],
    changes: [],
    parts: [],
  }
}

const decoder = new TextDecoder('utf-8', { fatal: true })

/** Markdown converter for the neutral tracker model. */
export const markdownFormat: DocumentFormat = {
  id: 'markdown',
  async read(bytes) {
    let source: string
    try {
      source = decoder.decode(bytes)
    } catch {
      throw new DocumentFormatError(
        'The Markdown document could not be decoded as UTF-8.',
        { formatId: 'markdown', code: 'invalid-utf8' },
      )
    }
    return parseMarkdown(source)
  },
}
