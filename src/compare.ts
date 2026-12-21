import type {
  DocumentChangeWire,
  DocumentParagraphWire,
  DocumentStoryWire,
} from '@scribo/contracts'
import type { DocumentVersionSnapshot } from '@scribo/core'
import { OoxmlError, parseDocx, type OoxmlDocument } from '@scribo/ooxml'

import { verifySnapshotIntegrity } from './chain'
import { TrackerRefusalError } from './errors'
import type { TrackerRefusal } from './schema'
import { alignSimilarityMatches } from './similarity'

export type ComparisonChangeKind =
  'unchanged' | 'added' | 'removed' | 'modified' | 'reformatted'

export type TextDeltaSegment = {
  readonly kind: 'unchanged' | 'added' | 'removed'
  readonly text: string
}

export type ParagraphAlignment =
  'source_para_id' | 'text' | 'similarity' | 'none'

type MatchedAlignment = Exclude<ParagraphAlignment, 'none'>

export type ParagraphComparison = {
  readonly kind: ComparisonChangeKind
  readonly storyPartName: string
  readonly paragraphId: string
  readonly fromParagraphId: string | null
  readonly toParagraphId: string | null
  readonly sourceParaId?: string
  readonly text: string
  readonly fromText: string
  readonly toText: string
  readonly fromStyleId?: string
  readonly toStyleId?: string
  readonly formatChanged: boolean
  readonly deltas: readonly TextDeltaSegment[]
  readonly alignment: ParagraphAlignment
}

export type TableComparison = {
  readonly kind: 'unchanged' | 'added' | 'removed' | 'modified'
  readonly storyPartName: string
  readonly fromTableIndex: number | null
  readonly toTableIndex: number | null
  readonly fromXml: string | null
  readonly toXml: string | null
  readonly fromRowCount: number
  readonly toRowCount: number
  readonly fromCellCount: number
  readonly toCellCount: number
}

export type AttributedChange = {
  readonly id: string
  readonly kind: DocumentChangeWire['kind']
  readonly elementName: DocumentChangeWire['elementName']
  readonly author?: string
  readonly date?: string
  readonly ooxmlId?: string
  readonly storyPartName: string
  readonly paragraphId?: string
  readonly runId?: string
  readonly text: string
  readonly undecidable?: DocumentChangeWire['undecidable']
  readonly introducedInTarget: boolean
  readonly removedFromTarget?: boolean
}

export type VersionComparisonSummary = {
  readonly totalParagraphs: number
  readonly unchanged: number
  readonly added: number
  readonly removed: number
  readonly modified: number
  readonly reformatted: number
  readonly tables: {
    readonly total: number
    readonly unchanged: number
    readonly added: number
    readonly removed: number
    readonly modified: number
  }
  readonly trackedChanges: number
  readonly refusals: number
}

export type VersionComparison = {
  readonly fromVersionId?: string
  readonly toVersionId?: string
  readonly fromContentHash?: string
  readonly toContentHash?: string
  readonly paragraphs: readonly ParagraphComparison[]
  readonly tables: readonly TableComparison[]
  readonly attributedChanges: readonly AttributedChange[]
  readonly nonStoryChanges: readonly string[]
  readonly refusals: readonly TrackerRefusal[]
  readonly summary: VersionComparisonSummary
  readonly equal?: boolean
}

export type CompareVersionsOptions = {
  readonly strict?: boolean
}

export type CompareOoxmlDocumentsOptions = CompareVersionsOptions & {
  readonly fromVersionId?: string
  readonly toVersionId?: string
  readonly fromContentHash?: string
  readonly toContentHash?: string
  readonly byteIdentical?: boolean
}

type StoryPair = {
  readonly partName: string
  readonly from?: DocumentStoryWire
  readonly to?: DocumentStoryWire
}

type ParagraphMatch = {
  readonly fromIndex: number
  readonly toIndex: number
  readonly alignment: MatchedAlignment
}

type MatchResult = {
  readonly matches: readonly ParagraphMatch[]
  readonly matchedFrom: ReadonlySet<number>
  readonly matchedTo: ReadonlySet<number>
}

function storyPairs(
  fromModel: OoxmlDocument['model'],
  toModel: OoxmlDocument['model'],
): readonly StoryPair[] {
  const pairs = new Map<
    string,
    { partName: string; from?: DocumentStoryWire; to?: DocumentStoryWire }
  >()
  for (const story of fromModel.stories) {
    pairs.set(story.partName, { partName: story.partName, from: story })
  }
  for (const story of toModel.stories) {
    const existing = pairs.get(story.partName)
    if (existing) existing.to = story
    else pairs.set(story.partName, { partName: story.partName, to: story })
  }
  return [...pairs.values()]
}

function paragraphText(paragraph: DocumentParagraphWire): string {
  return paragraph.runs.map((run) => run.text).join('')
}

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

function countBy<T>(
  items: readonly T[],
  keyOf: (item: T) => string | undefined,
): Map<string, number> {
  const counts = new Map<string, number>()
  for (const item of items) {
    const key = keyOf(item)
    if (key === undefined) continue
    counts.set(key, (counts.get(key) ?? 0) + 1)
  }
  return counts
}

function alignParagraphs(
  fromParagraphs: readonly DocumentParagraphWire[],
  toParagraphs: readonly DocumentParagraphWire[],
  byteIdentical = false,
): MatchResult {
  if (byteIdentical) {
    const matches: ParagraphMatch[] = []
    const matchedFrom = new Set<number>()
    const matchedTo = new Set<number>()
    const count = Math.min(fromParagraphs.length, toParagraphs.length)
    for (let index = 0; index < count; index += 1) {
      const fromParagraph = fromParagraphs[index]
      const toParagraph = toParagraphs[index]
      if (!fromParagraph || !toParagraph) continue
      const alignment: ParagraphMatch['alignment'] =
        fromParagraph.sourceParaId !== undefined &&
        fromParagraph.sourceParaId === toParagraph.sourceParaId
          ? 'source_para_id'
          : 'text'
      matches.push({ fromIndex: index, toIndex: index, alignment })
      matchedFrom.add(index)
      matchedTo.add(index)
    }
    return { matches, matchedFrom, matchedTo }
  }
  const fromIdCounts = countBy(
    fromParagraphs,
    (paragraph) => paragraph.sourceParaId,
  )
  const toIdCounts = countBy(
    toParagraphs,
    (paragraph) => paragraph.sourceParaId,
  )
  const fromTextCounts = countBy(fromParagraphs, paragraphText)
  const toTextCounts = countBy(toParagraphs, paragraphText)

  const ambiguousFrom = new Set<number>()
  const ambiguousTo = new Set<number>()
  for (let index = 0; index < fromParagraphs.length; index += 1) {
    const id = fromParagraphs[index].sourceParaId
    if (id === undefined) continue
    if ((fromIdCounts.get(id) ?? 0) > 1 || (toIdCounts.get(id) ?? 0) > 1) {
      ambiguousFrom.add(index)
    }
  }
  for (let index = 0; index < toParagraphs.length; index += 1) {
    const id = toParagraphs[index].sourceParaId
    if (id === undefined) continue
    if ((toIdCounts.get(id) ?? 0) > 1 || (fromIdCounts.get(id) ?? 0) > 1) {
      ambiguousTo.add(index)
    }
  }

  const matches: ParagraphMatch[] = []
  const matchedFrom = new Set<number>()
  const matchedTo = new Set<number>()

  const toBySourceId = new Map<string, number>()
  for (let index = 0; index < toParagraphs.length; index += 1) {
    if (ambiguousTo.has(index)) continue
    const id = toParagraphs[index].sourceParaId
    if (id !== undefined) toBySourceId.set(id, index)
  }
  for (let fromIndex = 0; fromIndex < fromParagraphs.length; fromIndex += 1) {
    if (ambiguousFrom.has(fromIndex)) continue
    const id = fromParagraphs[fromIndex].sourceParaId
    if (id === undefined) continue
    const toIndex = toBySourceId.get(id)
    if (toIndex === undefined) continue
    if (matchedTo.has(toIndex)) continue
    matches.push({ fromIndex, toIndex, alignment: 'source_para_id' })
    matchedFrom.add(fromIndex)
    matchedTo.add(toIndex)
  }

  const fromByText = new Map<string, number>()
  for (let index = 0; index < fromParagraphs.length; index += 1) {
    if (matchedFrom.has(index) || ambiguousFrom.has(index)) continue
    const text = paragraphText(fromParagraphs[index])
    if ((fromTextCounts.get(text) ?? 0) !== 1) continue
    fromByText.set(text, index)
  }
  const toByText = new Map<string, number>()
  for (let index = 0; index < toParagraphs.length; index += 1) {
    if (matchedTo.has(index) || ambiguousTo.has(index)) continue
    const text = paragraphText(toParagraphs[index])
    if ((toTextCounts.get(text) ?? 0) !== 1) continue
    toByText.set(text, index)
  }
  for (const [text, fromIndex] of fromByText) {
    const toIndex = toByText.get(text)
    if (toIndex === undefined) continue
    if (matchedTo.has(toIndex)) continue
    matches.push({ fromIndex, toIndex, alignment: 'text' })
    matchedFrom.add(fromIndex)
    matchedTo.add(toIndex)
  }

  const similarity = alignSimilarityMatches({
    fromParagraphs: fromParagraphs.map((paragraph) => ({
      text: paragraphText(paragraph),
      ...(paragraph.styleId === undefined
        ? {}
        : { styleId: paragraph.styleId }),
    })),
    toParagraphs: toParagraphs.map((paragraph) => ({
      text: paragraphText(paragraph),
      ...(paragraph.styleId === undefined
        ? {}
        : { styleId: paragraph.styleId }),
    })),
    matches: matches.map((match) => ({
      fromIndex: match.fromIndex,
      toIndex: match.toIndex,
    })),
    matchedFrom,
    matchedTo,
    excludedFrom: ambiguousFrom,
    excludedTo: ambiguousTo,
  })
  for (const match of similarity.matches) {
    matches.push({
      fromIndex: match.fromIndex,
      toIndex: match.toIndex,
      alignment: 'similarity',
    })
    matchedFrom.add(match.fromIndex)
    matchedTo.add(match.toIndex)
  }

  return { matches, matchedFrom, matchedTo }
}

function tokenizeText(text: string): string[] {
  return text.match(/[\p{L}\p{N}_]+|\s+|[^\s\p{L}\p{N}_]/gu) ?? []
}

type RawDelta = { kind: 'unchanged' | 'added' | 'removed'; text: string }

function coalesceDeltas(parts: readonly RawDelta[]): TextDeltaSegment[] {
  const segments: Array<{ kind: RawDelta['kind']; text: string }> = []
  for (const part of parts) {
    if (part.text.length === 0) continue
    const previous = segments.at(-1)
    if (previous && previous.kind === part.kind) previous.text += part.text
    else segments.push({ kind: part.kind, text: part.text })
  }
  return segments
}

function diffTokens(fromText: string, toText: string): TextDeltaSegment[] {
  if (fromText === toText) {
    return fromText.length === 0 ? [] : [{ kind: 'unchanged', text: fromText }]
  }
  const fromTokens = tokenizeText(fromText)
  const toTokens = tokenizeText(toText)

  let prefix = 0
  while (
    prefix < fromTokens.length &&
    prefix < toTokens.length &&
    fromTokens[prefix] === toTokens[prefix]
  ) {
    prefix += 1
  }
  let suffix = 0
  while (
    suffix < fromTokens.length - prefix &&
    suffix < toTokens.length - prefix &&
    fromTokens[fromTokens.length - 1 - suffix] ===
      toTokens[toTokens.length - 1 - suffix]
  ) {
    suffix += 1
  }

  const parts: RawDelta[] = []
  for (let index = 0; index < prefix; index += 1) {
    parts.push({ kind: 'unchanged', text: fromTokens[index] })
  }

  const middleFrom = fromTokens.slice(prefix, fromTokens.length - suffix)
  const middleTo = toTokens.slice(prefix, toTokens.length - suffix)
  const product = middleFrom.length * middleTo.length
  if (middleFrom.length > 0 && middleTo.length > 0 && product <= 1_000_000) {
    const rows = middleFrom.length
    const columns = middleTo.length
    const width = columns + 1
    const table = new Uint32Array((rows + 1) * width)
    for (let i = rows - 1; i >= 0; i -= 1) {
      for (let j = columns - 1; j >= 0; j -= 1) {
        table[i * width + j] =
          middleFrom[i] === middleTo[j]
            ? 1 + table[(i + 1) * width + j + 1]
            : Math.max(table[(i + 1) * width + j], table[i * width + j + 1])
      }
    }
    let i = 0
    let j = 0
    while (i < rows && j < columns) {
      if (
        middleFrom[i] === middleTo[j] &&
        table[i * width + j] === 1 + table[(i + 1) * width + j + 1]
      ) {
        parts.push({ kind: 'unchanged', text: middleFrom[i] })
        i += 1
        j += 1
      } else if (table[(i + 1) * width + j] >= table[i * width + j + 1]) {
        parts.push({ kind: 'removed', text: middleFrom[i] })
        i += 1
      } else {
        parts.push({ kind: 'added', text: middleTo[j] })
        j += 1
      }
    }
    while (i < rows) {
      parts.push({ kind: 'removed', text: middleFrom[i] })
      i += 1
    }
    while (j < columns) {
      parts.push({ kind: 'added', text: middleTo[j] })
      j += 1
    }
  } else {
    for (const token of middleFrom) parts.push({ kind: 'removed', text: token })
    for (const token of middleTo) parts.push({ kind: 'added', text: token })
  }

  for (
    let index = fromTokens.length - suffix;
    index < fromTokens.length;
    index += 1
  ) {
    parts.push({ kind: 'unchanged', text: fromTokens[index] })
  }
  return coalesceDeltas(parts)
}

function makeRemovedParagraph(
  storyPartName: string,
  paragraph: DocumentParagraphWire,
): ParagraphComparison {
  const text = paragraphText(paragraph)
  return {
    kind: 'removed',
    storyPartName,
    paragraphId: paragraph.id,
    fromParagraphId: paragraph.id,
    toParagraphId: null,
    ...(paragraph.sourceParaId === undefined
      ? {}
      : { sourceParaId: paragraph.sourceParaId }),
    text,
    fromText: text,
    toText: '',
    ...(paragraph.styleId === undefined
      ? {}
      : { fromStyleId: paragraph.styleId }),
    formatChanged: false,
    deltas: text.length === 0 ? [] : [{ kind: 'removed', text }],
    alignment: 'none',
  }
}

function makeAddedParagraph(
  storyPartName: string,
  paragraph: DocumentParagraphWire,
): ParagraphComparison {
  const text = paragraphText(paragraph)
  return {
    kind: 'added',
    storyPartName,
    paragraphId: paragraph.id,
    fromParagraphId: null,
    toParagraphId: paragraph.id,
    ...(paragraph.sourceParaId === undefined
      ? {}
      : { sourceParaId: paragraph.sourceParaId }),
    text,
    fromText: '',
    toText: text,
    ...(paragraph.styleId === undefined
      ? {}
      : { toStyleId: paragraph.styleId }),
    formatChanged: false,
    deltas: text.length === 0 ? [] : [{ kind: 'added', text }],
    alignment: 'none',
  }
}

function makeMatchedParagraph(
  storyPartName: string,
  fromParagraph: DocumentParagraphWire,
  toParagraph: DocumentParagraphWire,
  alignment: MatchedAlignment,
): ParagraphComparison {
  const fromText = paragraphText(fromParagraph)
  const toText = paragraphText(toParagraph)
  const formatChanged =
    paragraphFormatSignature(fromParagraph) !==
    paragraphFormatSignature(toParagraph)
  const kind: ComparisonChangeKind =
    fromText === toText
      ? formatChanged
        ? 'reformatted'
        : 'unchanged'
      : 'modified'
  const deltas =
    fromText === toText
      ? fromText.length === 0
        ? []
        : [{ kind: 'unchanged' as const, text: fromText }]
      : diffTokens(fromText, toText)
  const sourceParaId = toParagraph.sourceParaId ?? fromParagraph.sourceParaId

  return {
    kind,
    storyPartName,
    paragraphId: toParagraph.id,
    fromParagraphId: fromParagraph.id,
    toParagraphId: toParagraph.id,
    ...(sourceParaId === undefined ? {} : { sourceParaId }),
    text: toText,
    fromText,
    toText,
    ...(fromParagraph.styleId === undefined
      ? {}
      : { fromStyleId: fromParagraph.styleId }),
    ...(toParagraph.styleId === undefined
      ? {}
      : { toStyleId: toParagraph.styleId }),
    formatChanged,
    deltas,
    alignment,
  }
}

function compareStoryParagraphs(
  storyPartName: string,
  fromParagraphs: readonly DocumentParagraphWire[],
  toParagraphs: readonly DocumentParagraphWire[],
  byteIdentical = false,
): readonly ParagraphComparison[] {
  const { matches, matchedFrom, matchedTo } = alignParagraphs(
    fromParagraphs,
    toParagraphs,
    byteIdentical,
  )
  const matchByTo = new Map<number, ParagraphMatch>()
  for (const match of matches) matchByTo.set(match.toIndex, match)

  const removed: Array<{ fromIndex: number; comparison: ParagraphComparison }> =
    []
  for (let fromIndex = 0; fromIndex < fromParagraphs.length; fromIndex += 1) {
    if (matchedFrom.has(fromIndex)) continue
    removed.push({
      fromIndex,
      comparison: makeRemovedParagraph(
        storyPartName,
        fromParagraphs[fromIndex],
      ),
    })
  }

  const comparisons: ParagraphComparison[] = []
  let removedCursor = 0
  for (let toIndex = 0; toIndex < toParagraphs.length; toIndex += 1) {
    const match = matchByTo.get(toIndex)
    if (match) {
      while (
        removedCursor < removed.length &&
        removed[removedCursor].fromIndex < match.fromIndex
      ) {
        comparisons.push(removed[removedCursor].comparison)
        removedCursor += 1
      }
      comparisons.push(
        makeMatchedParagraph(
          storyPartName,
          fromParagraphs[match.fromIndex],
          toParagraphs[toIndex],
          match.alignment,
        ),
      )
    } else if (!matchedTo.has(toIndex)) {
      comparisons.push(makeAddedParagraph(storyPartName, toParagraphs[toIndex]))
    }
  }
  while (removedCursor < removed.length) {
    comparisons.push(removed[removedCursor].comparison)
    removedCursor += 1
  }
  return comparisons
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

function extractStoryTables(
  story: DocumentStoryWire | undefined,
): readonly ExtractedTable[] {
  if (!story) return []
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
  return tables
}

function makeTableComparison(
  kind: 'unchanged' | 'added' | 'removed' | 'modified',
  storyPartName: string,
  fromTableIndex: number | null,
  toTableIndex: number | null,
  fromTable: ExtractedTable | undefined,
  toTable: ExtractedTable | undefined,
): TableComparison {
  return {
    kind,
    storyPartName,
    fromTableIndex,
    toTableIndex,
    fromXml: fromTable?.xml ?? null,
    toXml: toTable?.xml ?? null,
    fromRowCount: fromTable?.rowCount ?? 0,
    toRowCount: toTable?.rowCount ?? 0,
    fromCellCount: fromTable?.cellCount ?? 0,
    toCellCount: toTable?.cellCount ?? 0,
  }
}

function tableAnchors(
  fromTables: readonly ExtractedTable[],
  toTables: readonly ExtractedTable[],
): readonly (readonly [number, number])[] {
  const rows = fromTables.length
  const columns = toTables.length
  const width = columns + 1
  const table = new Uint32Array((rows + 1) * width)
  for (let i = rows - 1; i >= 0; i -= 1) {
    for (let j = columns - 1; j >= 0; j -= 1) {
      table[i * width + j] =
        fromTables[i].xml === toTables[j].xml
          ? 1 + table[(i + 1) * width + j + 1]
          : Math.max(table[(i + 1) * width + j], table[i * width + j + 1])
    }
  }
  const anchors: Array<readonly [number, number]> = []
  let i = 0
  let j = 0
  while (i < rows && j < columns) {
    if (
      fromTables[i].xml === toTables[j].xml &&
      table[i * width + j] === 1 + table[(i + 1) * width + j + 1]
    ) {
      anchors.push([i, j])
      i += 1
      j += 1
    } else if (table[(i + 1) * width + j] >= table[i * width + j + 1]) {
      i += 1
    } else {
      j += 1
    }
  }
  return anchors
}

function compareStoryTables(
  storyPartName: string,
  fromTables: readonly ExtractedTable[],
  toTables: readonly ExtractedTable[],
): readonly TableComparison[] {
  if (fromTables.length === 0 && toTables.length === 0) return []
  const anchors = tableAnchors(fromTables, toTables)
  const comparisons: TableComparison[] = []

  const pushGap = (
    fromStart: number,
    fromEnd: number,
    toStart: number,
    toEnd: number,
  ) => {
    let fromIndex = fromStart
    let toIndex = toStart
    while (fromIndex < fromEnd && toIndex < toEnd) {
      const fromTable = fromTables[fromIndex]
      const toTable = toTables[toIndex]
      const kind = fromTable.xml === toTable.xml ? 'unchanged' : 'modified'
      comparisons.push(
        makeTableComparison(
          kind,
          storyPartName,
          fromIndex,
          toIndex,
          fromTable,
          toTable,
        ),
      )
      fromIndex += 1
      toIndex += 1
    }
    while (fromIndex < fromEnd) {
      comparisons.push(
        makeTableComparison(
          'removed',
          storyPartName,
          fromIndex,
          null,
          fromTables[fromIndex],
          undefined,
        ),
      )
      fromIndex += 1
    }
    while (toIndex < toEnd) {
      comparisons.push(
        makeTableComparison(
          'added',
          storyPartName,
          null,
          toIndex,
          undefined,
          toTables[toIndex],
        ),
      )
      toIndex += 1
    }
  }

  let fromCursor = 0
  let toCursor = 0
  for (const [fromIndex, toIndex] of anchors) {
    pushGap(fromCursor, fromIndex, toCursor, toIndex)
    comparisons.push(
      makeTableComparison(
        'unchanged',
        storyPartName,
        fromIndex,
        toIndex,
        fromTables[fromIndex],
        toTables[toIndex],
      ),
    )
    fromCursor = fromIndex + 1
    toCursor = toIndex + 1
  }
  pushGap(fromCursor, fromTables.length, toCursor, toTables.length)
  return comparisons
}

function primaryChangeKey(change: DocumentChangeWire): string {
  return change.ooxmlId !== undefined
    ? `ooxml:${change.storyPartName}:${change.ooxmlId}`
    : `id:${change.storyPartName}:${change.id}`
}

function undecidableCode(
  undecidable: NonNullable<DocumentChangeWire['undecidable']>,
): 'unsupported_construct' | 'missing_property_snapshot' {
  return undecidable === 'missing-property-snapshot'
    ? 'missing_property_snapshot'
    : 'unsupported_construct'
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

function compareNonStoryParts(
  fromModel: OoxmlDocument['model'],
  toModel: OoxmlDocument['model'],
): readonly string[] {
  const changed: string[] = []
  if (canonicalJson(fromModel.styles) !== canonicalJson(toModel.styles)) {
    changed.push('styles')
  }
  if (canonicalJson(fromModel.numbering) !== canonicalJson(toModel.numbering)) {
    changed.push('numbering')
  }
  if (
    canonicalJson(fromModel.relationships) !==
    canonicalJson(toModel.relationships)
  ) {
    changed.push('relationships')
  }
  if (canonicalJson(fromModel.comments) !== canonicalJson(toModel.comments)) {
    changed.push('comments')
  }
  if (canonicalJson(fromModel.markings) !== canonicalJson(toModel.markings)) {
    changed.push('markings')
  }
  if (
    canonicalJson(fromModel.preservedXmlFragments) !==
    canonicalJson(toModel.preservedXmlFragments)
  ) {
    changed.push('preservedXmlFragments')
  }
  return changed
}

function attributedChangeRecord(
  change: DocumentChangeWire,
  introducedInTarget: boolean,
  removedFromTarget: boolean,
): AttributedChange {
  return {
    id: change.id,
    kind: change.kind,
    elementName: change.elementName,
    ...(change.author === undefined ? {} : { author: change.author }),
    ...(change.date === undefined ? {} : { date: change.date }),
    ...(change.ooxmlId === undefined ? {} : { ooxmlId: change.ooxmlId }),
    storyPartName: change.storyPartName,
    ...(change.paragraphId === undefined
      ? {}
      : { paragraphId: change.paragraphId }),
    ...(change.runId === undefined ? {} : { runId: change.runId }),
    text: change.text,
    ...(change.undecidable === undefined
      ? {}
      : { undecidable: change.undecidable }),
    introducedInTarget,
    ...(removedFromTarget ? { removedFromTarget: true } : {}),
  }
}

function extractAttributedChanges(
  fromDoc: OoxmlDocument,
  toDoc: OoxmlDocument,
  options: CompareOoxmlDocumentsOptions,
  refusals: TrackerRefusal[],
): readonly AttributedChange[] {
  const fromKeys = new Set(fromDoc.model.changes.map(primaryChangeKey))
  const toKeys = new Set(toDoc.model.changes.map(primaryChangeKey))
  const changes: AttributedChange[] = []
  const recordUndecidable = (
    change: DocumentChangeWire,
    versionId: string | undefined,
  ) => {
    if (change.undecidable === undefined) return
    const refusal: TrackerRefusal = {
      code: undecidableCode(change.undecidable),
      message: `Tracked change ${change.id} in ${change.storyPartName} cannot be resolved (${change.undecidable}).`,
      ...(versionId === undefined ? {} : { versionId }),
      partName: change.storyPartName,
      ...(change.paragraphId === undefined
        ? {}
        : { paragraphId: change.paragraphId }),
    }
    if (options.strict) throw new TrackerRefusalError(refusal)
    refusals.push(refusal)
  }
  for (const change of toDoc.model.changes) {
    const introducedInTarget = !fromKeys.has(primaryChangeKey(change))
    changes.push(attributedChangeRecord(change, introducedInTarget, false))
    recordUndecidable(change, options.toVersionId)
  }
  for (const change of fromDoc.model.changes) {
    if (toKeys.has(primaryChangeKey(change))) continue
    changes.push(attributedChangeRecord(change, false, true))
    recordUndecidable(change, options.fromVersionId)
  }
  return changes
}

export function compareOoxmlDocuments(
  fromDoc: OoxmlDocument,
  toDoc: OoxmlDocument,
  options: CompareOoxmlDocumentsOptions = {},
): VersionComparison {
  const paragraphs: ParagraphComparison[] = []
  const tables: TableComparison[] = []
  for (const pair of storyPairs(fromDoc.model, toDoc.model)) {
    paragraphs.push(
      ...compareStoryParagraphs(
        pair.partName,
        pair.from?.paragraphs ?? [],
        pair.to?.paragraphs ?? [],
        options.byteIdentical === true,
      ),
    )
    tables.push(
      ...compareStoryTables(
        pair.partName,
        extractStoryTables(pair.from),
        extractStoryTables(pair.to),
      ),
    )
  }

  const refusals: TrackerRefusal[] = []
  const attributedChanges = extractAttributedChanges(
    fromDoc,
    toDoc,
    options,
    refusals,
  )
  const nonStoryChanges = compareNonStoryParts(fromDoc.model, toDoc.model)

  const paragraphCounts: Record<ComparisonChangeKind, number> = {
    unchanged: 0,
    added: 0,
    removed: 0,
    modified: 0,
    reformatted: 0,
  }
  for (const paragraph of paragraphs) paragraphCounts[paragraph.kind] += 1
  const tableCounts = {
    total: tables.length,
    unchanged: 0,
    added: 0,
    removed: 0,
    modified: 0,
  }
  for (const table of tables) tableCounts[table.kind] += 1

  const summary: VersionComparisonSummary = {
    totalParagraphs: paragraphs.length,
    unchanged: paragraphCounts.unchanged,
    added: paragraphCounts.added,
    removed: paragraphCounts.removed,
    modified: paragraphCounts.modified,
    reformatted: paragraphCounts.reformatted,
    tables: tableCounts,
    trackedChanges: attributedChanges.length,
    refusals: refusals.length,
  }

  const equal =
    summary.added === 0 &&
    summary.removed === 0 &&
    summary.modified === 0 &&
    summary.reformatted === 0 &&
    tableCounts.added === 0 &&
    tableCounts.removed === 0 &&
    tableCounts.modified === 0 &&
    refusals.length === 0 &&
    nonStoryChanges.length === 0 &&
    !attributedChanges.some(
      (change) =>
        change.introducedInTarget || change.removedFromTarget === true,
    )

  return {
    ...(options.fromVersionId === undefined
      ? {}
      : { fromVersionId: options.fromVersionId }),
    ...(options.toVersionId === undefined
      ? {}
      : { toVersionId: options.toVersionId }),
    ...(options.fromContentHash === undefined
      ? {}
      : { fromContentHash: options.fromContentHash }),
    ...(options.toContentHash === undefined
      ? {}
      : { toContentHash: options.toContentHash }),
    paragraphs,
    tables,
    attributedChanges,
    nonStoryChanges,
    refusals,
    summary,
    equal,
  }
}

async function parseSnapshotDocument(
  snapshot: DocumentVersionSnapshot,
): Promise<OoxmlDocument> {
  try {
    return await parseDocx(snapshot.bytes)
  } catch (error) {
    if (error instanceof OoxmlError) {
      throw new TrackerRefusalError(
        'invalid_package',
        `Version ${snapshot.meta.versionId} could not be parsed as a document package.`,
        { versionId: snapshot.meta.versionId },
      )
    }
    throw error
  }
}

export async function compareVersionSnapshots(
  fromSnapshot: DocumentVersionSnapshot,
  toSnapshot: DocumentVersionSnapshot,
  options: CompareVersionsOptions = {},
): Promise<VersionComparison> {
  await verifySnapshotIntegrity(fromSnapshot)
  await verifySnapshotIntegrity(toSnapshot)
  const byteIdentical = sameBytes(fromSnapshot.bytes, toSnapshot.bytes)
  const fromDoc = await parseSnapshotDocument(fromSnapshot)
  const toDoc = byteIdentical
    ? fromDoc
    : await parseSnapshotDocument(toSnapshot)
  return compareOoxmlDocuments(fromDoc, toDoc, {
    ...options,
    ...(byteIdentical ? { byteIdentical: true } : {}),
    fromVersionId: fromSnapshot.meta.versionId,
    toVersionId: toSnapshot.meta.versionId,
    fromContentHash: fromSnapshot.meta.contentHash,
    toContentHash: toSnapshot.meta.contentHash,
  })
}

function sameBytes(left: Uint8Array, right: Uint8Array): boolean {
  if (left.byteLength !== right.byteLength) return false
  for (let index = 0; index < left.byteLength; index += 1) {
    if (left[index] !== right[index]) return false
  }
  return true
}
