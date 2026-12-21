import { verifySnapshotIntegrity, type DocumentVersionSnapshot } from './chain'
import { TrackerRefusalError } from './errors'
import { docxFormat } from './formats/docx/format'
import {
  DocumentFormatError,
  trackedParagraphId,
  type DocumentFormat,
  type TrackedDocument,
  type TrackedParagraph,
  type TrackedRevision,
  type TrackedRevisionElementName,
  type TrackedRevisionKind,
  type TrackedRevisionUndecidable,
  type TrackedStory,
  type TrackedTable,
} from './model'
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
  readonly kind: TrackedRevisionKind
  readonly elementName: TrackedRevisionElementName
  readonly author?: string
  readonly date?: string
  readonly ooxmlId?: string
  readonly storyPartName: string
  readonly paragraphId?: string
  readonly runId?: string
  readonly text: string
  readonly undecidable?: TrackedRevisionUndecidable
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
  readonly format?: DocumentFormat
}

export type CompareDocumentsOptions = CompareVersionsOptions & {
  readonly fromVersionId?: string
  readonly toVersionId?: string
  readonly fromContentHash?: string
  readonly toContentHash?: string
  readonly byteIdentical?: boolean
}

export type CompareOoxmlDocumentsOptions = CompareDocumentsOptions

type StoryPair = {
  readonly partName: string
  readonly from?: TrackedStory
  readonly to?: TrackedStory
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
  fromDocument: TrackedDocument,
  toDocument: TrackedDocument,
): readonly StoryPair[] {
  const pairs = new Map<
    string,
    { partName: string; from?: TrackedStory; to?: TrackedStory }
  >()
  for (const story of fromDocument.stories) {
    pairs.set(story.id, { partName: story.id, from: story })
  }
  for (const story of toDocument.stories) {
    const existing = pairs.get(story.id)
    if (existing) existing.to = story
    else pairs.set(story.id, { partName: story.id, to: story })
  }
  return [...pairs.values()]
}

function paragraphText(paragraph: TrackedParagraph): string {
  return paragraph.text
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
  fromParagraphs: readonly TrackedParagraph[],
  toParagraphs: readonly TrackedParagraph[],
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
        fromParagraph.sourceId !== undefined &&
        fromParagraph.sourceId === toParagraph.sourceId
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
    (paragraph) => paragraph.sourceId,
  )
  const toIdCounts = countBy(toParagraphs, (paragraph) => paragraph.sourceId)
  const fromTextCounts = countBy(fromParagraphs, paragraphText)
  const toTextCounts = countBy(toParagraphs, paragraphText)

  const ambiguousFrom = new Set<number>()
  const ambiguousTo = new Set<number>()
  for (let index = 0; index < fromParagraphs.length; index += 1) {
    const id = fromParagraphs[index].sourceId
    if (id === undefined) continue
    if ((fromIdCounts.get(id) ?? 0) > 1 || (toIdCounts.get(id) ?? 0) > 1) {
      ambiguousFrom.add(index)
    }
  }
  for (let index = 0; index < toParagraphs.length; index += 1) {
    const id = toParagraphs[index].sourceId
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
    const id = toParagraphs[index].sourceId
    if (id !== undefined) toBySourceId.set(id, index)
  }
  for (let fromIndex = 0; fromIndex < fromParagraphs.length; fromIndex += 1) {
    if (ambiguousFrom.has(fromIndex)) continue
    const id = fromParagraphs[fromIndex].sourceId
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
      ...(paragraph.style === undefined ? {} : { style: paragraph.style }),
    })),
    toParagraphs: toParagraphs.map((paragraph) => ({
      text: paragraphText(paragraph),
      ...(paragraph.style === undefined ? {} : { style: paragraph.style }),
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
  paragraph: TrackedParagraph,
  paragraphId: string,
): ParagraphComparison {
  const text = paragraphText(paragraph)
  return {
    kind: 'removed',
    storyPartName,
    paragraphId,
    fromParagraphId: paragraphId,
    toParagraphId: null,
    ...(paragraph.sourceId === undefined
      ? {}
      : { sourceParaId: paragraph.sourceId }),
    text,
    fromText: text,
    toText: '',
    ...(paragraph.style === undefined ? {} : { fromStyleId: paragraph.style }),
    formatChanged: false,
    deltas: text.length === 0 ? [] : [{ kind: 'removed', text }],
    alignment: 'none',
  }
}

function makeAddedParagraph(
  storyPartName: string,
  paragraph: TrackedParagraph,
  paragraphId: string,
): ParagraphComparison {
  const text = paragraphText(paragraph)
  return {
    kind: 'added',
    storyPartName,
    paragraphId,
    fromParagraphId: null,
    toParagraphId: paragraphId,
    ...(paragraph.sourceId === undefined
      ? {}
      : { sourceParaId: paragraph.sourceId }),
    text,
    fromText: '',
    toText: text,
    ...(paragraph.style === undefined ? {} : { toStyleId: paragraph.style }),
    formatChanged: false,
    deltas: text.length === 0 ? [] : [{ kind: 'added', text }],
    alignment: 'none',
  }
}

function makeMatchedParagraph(
  storyPartName: string,
  fromParagraph: TrackedParagraph,
  toParagraph: TrackedParagraph,
  alignment: MatchedAlignment,
  fromParagraphId: string,
  toParagraphId: string,
): ParagraphComparison {
  const fromText = paragraphText(fromParagraph)
  const toText = paragraphText(toParagraph)
  const formatChanged =
    fromParagraph.formatSignature !== toParagraph.formatSignature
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
  const sourceParaId = toParagraph.sourceId ?? fromParagraph.sourceId

  return {
    kind,
    storyPartName,
    paragraphId: toParagraphId,
    fromParagraphId,
    toParagraphId,
    ...(sourceParaId === undefined ? {} : { sourceParaId }),
    text: toText,
    fromText,
    toText,
    ...(fromParagraph.style === undefined
      ? {}
      : { fromStyleId: fromParagraph.style }),
    ...(toParagraph.style === undefined
      ? {}
      : { toStyleId: toParagraph.style }),
    formatChanged,
    deltas,
    alignment,
  }
}

function compareStoryParagraphs(
  storyPartName: string,
  fromParagraphs: readonly TrackedParagraph[],
  toParagraphs: readonly TrackedParagraph[],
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
        trackedParagraphId(fromParagraphs[fromIndex], fromIndex),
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
          trackedParagraphId(fromParagraphs[match.fromIndex], match.fromIndex),
          trackedParagraphId(toParagraphs[toIndex], toIndex),
        ),
      )
    } else if (!matchedTo.has(toIndex)) {
      comparisons.push(
        makeAddedParagraph(
          storyPartName,
          toParagraphs[toIndex],
          trackedParagraphId(toParagraphs[toIndex], toIndex),
        ),
      )
    }
  }
  while (removedCursor < removed.length) {
    comparisons.push(removed[removedCursor].comparison)
    removedCursor += 1
  }
  return comparisons
}

function makeTableComparison(
  kind: 'unchanged' | 'added' | 'removed' | 'modified',
  storyPartName: string,
  fromTableIndex: number | null,
  toTableIndex: number | null,
  fromTable: TrackedTable | undefined,
  toTable: TrackedTable | undefined,
): TableComparison {
  return {
    kind,
    storyPartName,
    fromTableIndex,
    toTableIndex,
    fromXml: fromTable?.content ?? null,
    toXml: toTable?.content ?? null,
    fromRowCount: fromTable?.rowCount ?? 0,
    toRowCount: toTable?.rowCount ?? 0,
    fromCellCount: fromTable?.cellCount ?? 0,
    toCellCount: toTable?.cellCount ?? 0,
  }
}

function tableAnchors(
  fromTables: readonly TrackedTable[],
  toTables: readonly TrackedTable[],
): readonly (readonly [number, number])[] {
  const rows = fromTables.length
  const columns = toTables.length
  const width = columns + 1
  const table = new Uint32Array((rows + 1) * width)
  for (let i = rows - 1; i >= 0; i -= 1) {
    for (let j = columns - 1; j >= 0; j -= 1) {
      table[i * width + j] =
        fromTables[i].content === toTables[j].content
          ? 1 + table[(i + 1) * width + j + 1]
          : Math.max(table[(i + 1) * width + j], table[i * width + j + 1])
    }
  }
  const anchors: Array<readonly [number, number]> = []
  let i = 0
  let j = 0
  while (i < rows && j < columns) {
    if (
      fromTables[i].content === toTables[j].content &&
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
  fromTables: readonly TrackedTable[],
  toTables: readonly TrackedTable[],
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
      const kind =
        fromTable.content === toTable.content ? 'unchanged' : 'modified'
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

function primaryChangeKey(revision: TrackedRevision): string {
  return revision.sourceId !== undefined
    ? `ooxml:${revision.storyId}:${revision.sourceId}`
    : `id:${revision.storyId}:${revision.id}`
}

function undecidableCode(
  undecidable: TrackedRevisionUndecidable,
): 'unsupported_construct' | 'missing_property_snapshot' {
  return undecidable === 'missing-property-snapshot'
    ? 'missing_property_snapshot'
    : 'unsupported_construct'
}

function compareNonStoryParts(
  fromDocument: TrackedDocument,
  toDocument: TrackedDocument,
): readonly string[] {
  const changed: string[] = []
  const seen = new Set<string>()
  const toByName = new Map(toDocument.parts.map((part) => [part.name, part]))
  const fromNames = new Set<string>()
  for (const part of fromDocument.parts) {
    fromNames.add(part.name)
    const other = toByName.get(part.name)
    if (other === undefined || other.signature !== part.signature) {
      if (!seen.has(part.name)) {
        seen.add(part.name)
        changed.push(part.name)
      }
    }
  }
  for (const part of toDocument.parts) {
    if (fromNames.has(part.name) || seen.has(part.name)) continue
    seen.add(part.name)
    changed.push(part.name)
  }
  return changed
}

function defaultElementName(
  revision: TrackedRevision,
): TrackedRevisionElementName {
  if (revision.kind === 'insert') return 'ins'
  if (revision.kind === 'delete') return 'del'
  if (revision.kind === 'move') {
    return revision.direction === 'to' ? 'moveTo' : 'moveFrom'
  }
  return revision.scope === 'paragraph' ? 'pPrChange' : 'rPrChange'
}

function attributedChangeRecord(
  revision: TrackedRevision,
  introducedInTarget: boolean,
  removedFromTarget: boolean,
): AttributedChange {
  return {
    id: revision.id,
    kind: revision.kind,
    elementName: revision.sourceElement ?? defaultElementName(revision),
    ...(revision.author === undefined ? {} : { author: revision.author }),
    ...(revision.date === undefined ? {} : { date: revision.date }),
    ...(revision.sourceId === undefined ? {} : { ooxmlId: revision.sourceId }),
    storyPartName: revision.storyId,
    ...(revision.paragraphId === undefined
      ? {}
      : { paragraphId: revision.paragraphId }),
    ...(revision.runId === undefined ? {} : { runId: revision.runId }),
    text: revision.text,
    ...(revision.undecidable === undefined
      ? {}
      : { undecidable: revision.undecidable }),
    introducedInTarget,
    ...(removedFromTarget ? { removedFromTarget: true } : {}),
  }
}

function extractAttributedChanges(
  fromDocument: TrackedDocument,
  toDocument: TrackedDocument,
  options: CompareDocumentsOptions,
  refusals: TrackerRefusal[],
): readonly AttributedChange[] {
  const fromKeys = new Set(fromDocument.changes.map(primaryChangeKey))
  const toKeys = new Set(toDocument.changes.map(primaryChangeKey))
  const changes: AttributedChange[] = []
  const recordUndecidable = (
    revision: TrackedRevision,
    versionId: string | undefined,
  ) => {
    if (revision.undecidable === undefined) return
    const refusal: TrackerRefusal = {
      code: undecidableCode(revision.undecidable),
      message: `Tracked change ${revision.id} in ${revision.storyId} cannot be resolved (${revision.undecidable}).`,
      ...(versionId === undefined ? {} : { versionId }),
      partName: revision.storyId,
      ...(revision.paragraphId === undefined
        ? {}
        : { paragraphId: revision.paragraphId }),
    }
    if (options.strict) throw new TrackerRefusalError(refusal)
    refusals.push(refusal)
  }
  for (const revision of toDocument.changes) {
    const introducedInTarget = !fromKeys.has(primaryChangeKey(revision))
    changes.push(attributedChangeRecord(revision, introducedInTarget, false))
    recordUndecidable(revision, options.toVersionId)
  }
  for (const revision of fromDocument.changes) {
    if (toKeys.has(primaryChangeKey(revision))) continue
    changes.push(attributedChangeRecord(revision, false, true))
    recordUndecidable(revision, options.fromVersionId)
  }
  return changes
}

export function compareDocuments(
  fromDocument: TrackedDocument,
  toDocument: TrackedDocument,
  options: CompareDocumentsOptions = {},
): VersionComparison {
  const paragraphs: ParagraphComparison[] = []
  const tables: TableComparison[] = []
  for (const pair of storyPairs(fromDocument, toDocument)) {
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
        pair.from?.tables ?? [],
        pair.to?.tables ?? [],
      ),
    )
  }

  const refusals: TrackerRefusal[] = []
  const attributedChanges = extractAttributedChanges(
    fromDocument,
    toDocument,
    options,
    refusals,
  )
  const nonStoryChanges = compareNonStoryParts(fromDocument, toDocument)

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
  format: DocumentFormat,
): Promise<TrackedDocument> {
  try {
    return await format.read(snapshot.bytes)
  } catch (error) {
    if (error instanceof DocumentFormatError) {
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
  const format = options.format ?? docxFormat
  const byteIdentical = sameBytes(fromSnapshot.bytes, toSnapshot.bytes)
  const fromDocument = await parseSnapshotDocument(fromSnapshot, format)
  const toDocument = byteIdentical
    ? fromDocument
    : await parseSnapshotDocument(toSnapshot, format)
  return compareDocuments(fromDocument, toDocument, {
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
