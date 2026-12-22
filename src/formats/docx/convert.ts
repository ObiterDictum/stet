import type {
  DocumentChangeWire,
  DocumentParagraphWire,
  DocumentStoryWire,
} from '@scribo/contracts'
import { documentListMarkers } from '@scribo/core'
import type { OoxmlDocument } from '@scribo/ooxml'

import type {
  TrackedDocument,
  TrackedParagraph,
  TrackedPart,
  TrackedRevision,
  TrackedStory,
  TrackedTable,
} from '../../model'

function runFormatSignature(
  run: DocumentParagraphWire['runs'][number],
): string {
  return JSON.stringify([
    run.styleId ?? null,
    run.hyperlinkTarget ?? null,
    run.preservedXmlFragments,
  ])
}

function paragraphFormatSignature(paragraph: DocumentParagraphWire): string {
  return JSON.stringify([
    paragraph.styleId ?? null,
    paragraph.preservedXmlFragments,
    paragraph.runs.map(runFormatSignature),
  ])
}

function paragraphText(paragraph: DocumentParagraphWire): string {
  return paragraph.runs.map((run) => run.text).join('')
}

type ClauseNumbers = ReadonlyMap<string, string>

/** The automatic numbers of a document, as the editor shows them. */
export function clauseNumbers(model: OoxmlDocument['model']): ClauseNumbers {
  return new Map(
    [...documentListMarkers(model)].flatMap(([id, { text }]) =>
      /[\p{L}\p{N}]/u.test(text) ? [[id, text]] : [],
    ),
  )
}

function toTrackedParagraph(
  paragraph: DocumentParagraphWire,
  numbers: ClauseNumbers | undefined,
): TrackedParagraph {
  const label = numbers?.get(paragraph.id)
  return {
    id: paragraph.id,
    ...(paragraph.sourceParaId === undefined
      ? {}
      : { sourceId: paragraph.sourceParaId }),
    text: paragraphText(paragraph),
    ...(label === undefined ? {} : { label }),
    ...(paragraph.styleId === undefined ? {} : { style: paragraph.styleId }),
    formatSignature: paragraphFormatSignature(paragraph),
  }
}

type ExtractedTable = {
  readonly xml: string
  readonly rowCount: number
  readonly cellCount: number
}

function localTagName(tag: string): string | undefined {
  const match = /^<\/?\s*(?:[A-Za-z_][\w.-]*:)?([A-Za-z_][\w.-]*)/u.exec(tag)
  return match?.[1]
}

function extractTableXml(fragment: string): string[] {
  const tables: string[] = []
  const tagPattern = /<[^>]*>/g
  let depth = 0
  let start = -1
  let match: RegExpExecArray | null
  while ((match = tagPattern.exec(fragment)) !== null) {
    const tag = match[0]
    if (tag.startsWith('<!') || tag.startsWith('<?')) continue
    const closing = tag.startsWith('</')
    const local = localTagName(tag)
    if (local !== 'tbl') continue
    const selfClosing = /\/\s*>$/u.test(tag)
    if (!closing) {
      if (depth === 0) {
        if (selfClosing) {
          tables.push(fragment.slice(match.index, match.index + tag.length))
        } else {
          start = match.index
          depth = 1
        }
      } else if (!selfClosing) {
        depth += 1
      }
    } else if (depth > 0) {
      depth -= 1
      if (depth === 0 && start >= 0) {
        tables.push(fragment.slice(start, match.index + tag.length))
        start = -1
      }
    }
  }
  if (
    tables.length === 0 &&
    /<(?:[A-Za-z_][\w.-]*:)?tbl[\s/>]/u.test(fragment)
  ) {
    tables.push(fragment)
  }
  return tables
}

function countLocalTags(xml: string, localName: string): number {
  const tagPattern = /<[^>]*>/g
  let count = 0
  let match: RegExpExecArray | null
  while ((match = tagPattern.exec(xml)) !== null) {
    const tag = match[0]
    if (tag.startsWith('</') || tag.startsWith('<!') || tag.startsWith('<?')) {
      continue
    }
    if (localTagName(tag) === localName) count += 1
  }
  return count
}

function toTrackedTables(story: DocumentStoryWire): TrackedTable[] {
  const tables: ExtractedTable[] = []
  for (const fragment of story.preservedXmlFragments) {
    for (const xml of extractTableXml(fragment)) {
      tables.push({
        xml,
        rowCount: countLocalTags(xml, 'tr'),
        cellCount: countLocalTags(xml, 'tc'),
      })
    }
  }
  return tables.map((table) => ({
    content: table.xml,
    rowCount: table.rowCount,
    cellCount: table.cellCount,
  }))
}

export function toTrackedStory(
  story: DocumentStoryWire,
  numbers?: ClauseNumbers,
): TrackedStory {
  return {
    id: story.partName,
    kind: story.kind,
    paragraphs: story.paragraphs.map((paragraph) =>
      toTrackedParagraph(paragraph, numbers),
    ),
    tables: toTrackedTables(story),
  }
}

export function toTrackedRevision(change: DocumentChangeWire): TrackedRevision {
  return {
    id: change.id,
    kind: change.kind,
    sourceElement: change.elementName,
    ...(change.ooxmlId === undefined ? {} : { sourceId: change.ooxmlId }),
    ...(change.author === undefined ? {} : { author: change.author }),
    ...(change.date === undefined ? {} : { date: change.date }),
    storyId: change.storyPartName,
    ...(change.paragraphId === undefined
      ? {}
      : { paragraphId: change.paragraphId }),
    ...(change.runId === undefined ? {} : { runId: change.runId }),
    text: change.text,
    ...(change.undecidable === undefined
      ? {}
      : { undecidable: change.undecidable }),
    ...(change.kind === 'move' ? { direction: change.direction } : {}),
    ...(change.kind === 'property' ? { scope: change.scope } : {}),
    ...(change.pairId === undefined ? {} : { pairId: change.pairId }),
  }
}

function canonicalValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalValue)
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>
    const sorted: Record<string, unknown> = {}
    for (const key of Object.keys(record).sort()) {
      sorted[key] = canonicalValue(record[key])
    }
    return sorted
  }
  return value
}

function canonicalJson(value: unknown): string {
  return JSON.stringify(canonicalValue(value))
}

export function toTrackedParts(model: OoxmlDocument['model']): TrackedPart[] {
  return [
    { name: 'styles', signature: canonicalJson(model.styles) },
    { name: 'numbering', signature: canonicalJson(model.numbering) },
    { name: 'relationships', signature: canonicalJson(model.relationships) },
    { name: 'comments', signature: canonicalJson(model.comments) },
    { name: 'markings', signature: canonicalJson(model.markings) },
    {
      name: 'preservedXmlFragments',
      signature: canonicalJson(model.preservedXmlFragments),
    },
  ]
}

/** Maps a parsed Word document model into the neutral tracker model. */
export function toTrackedDocument(doc: OoxmlDocument): TrackedDocument {
  const numbers = clauseNumbers(doc.model)
  return {
    stories: doc.model.stories.map((story) => toTrackedStory(story, numbers)),
    changes: doc.model.changes.map(toTrackedRevision),
    parts: toTrackedParts(doc.model),
  }
}
