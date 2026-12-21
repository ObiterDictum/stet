import type {
  DocumentChangeWire,
  DocumentParagraphWire,
  DocumentStoryWire,
} from '@scribo/contracts'
import type { DocumentVersionMeta, DocumentVersionSnapshot } from '@scribo/core'
import { OoxmlError, parseDocx, type OoxmlDocument } from '@scribo/ooxml'

import { verifySnapshotIntegrity, verifyVersionChain } from './chain'
import { TrackerRefusalError } from './errors'
import type { TrackerRefusal, TrackerRefusalCode } from './schema'
import { alignSimilarityMatches } from './similarity'

export type SentenceSpan = {
  readonly index: number
  readonly text: string
  readonly startOffset: number
  readonly endOffset: number
}

const SENTENCE_ABBREVIATIONS = new Set([
  'mr.',
  'mrs.',
  'ms.',
  'dr.',
  'co.',
  'ltd.',
  'inc.',
  'no.',
  'cl.',
  's.',
  'para.',
  'v.',
  'e.g.',
  'i.e.',
])

function isAbbreviation(token: string, rawToken: string): boolean {
  if (SENTENCE_ABBREVIATIONS.has(token)) return true
  return /^[A-Za-z]\.$/u.test(rawToken)
}

function tokenBeforePeriod(
  text: string,
  periodIndex: number,
): {
  readonly token: string
  readonly rawToken: string
} {
  let start = periodIndex
  while (start > 0 && !/\s/u.test(text[start - 1])) start -= 1
  const rawToken = text.slice(start, periodIndex + 1)
  const token = rawToken.toLowerCase().replace(/^[^\p{L}\p{N}]+/u, '')
  return { token, rawToken }
}

export function splitParagraphSentences(text: string): readonly SentenceSpan[] {
  if (text.trim().length === 0) return []
  const spans: SentenceSpan[] = []
  let start = 0
  while (start < text.length && /\s/u.test(text[start])) start += 1
  let index = start
  const pushSpan = (endOffset: number) => {
    let trimmedEnd = endOffset
    while (trimmedEnd > start && /\s/u.test(text[trimmedEnd - 1])) {
      trimmedEnd -= 1
    }
    if (trimmedEnd <= start) return
    spans.push({
      index: spans.length,
      text: text.slice(start, trimmedEnd),
      startOffset: start,
      endOffset: trimmedEnd,
    })
  }

  while (index < text.length) {
    const character = text[index]
    if (character === '.' || character === '!' || character === '?') {
      let boundaryEnd = index + 1
      while (
        boundaryEnd < text.length &&
        /[)"'\]\u201d\u2019]/u.test(text[boundaryEnd])
      ) {
        boundaryEnd += 1
      }
      const boundary =
        boundaryEnd === text.length || /\s/u.test(text[boundaryEnd])
      if (boundary) {
        if (character === '.') {
          const { token, rawToken } = tokenBeforePeriod(text, index)
          if (isAbbreviation(token, rawToken)) {
            index += 1
            continue
          }
        }
        pushSpan(boundaryEnd)
        let nextStart = boundaryEnd
        while (nextStart < text.length && /\s/u.test(text[nextStart])) {
          nextStart += 1
        }
        start = nextStart
        index = nextStart
        continue
      }
    }
    index += 1
  }
  if (start < text.length) pushSpan(text.length)
  return spans
}

export type BlameChangeSource =
  'initial_version' | 'version_save' | 'tracked_change' | 'restored_version'

export type AttributionRecord = {
  readonly changeSource: BlameChangeSource
  readonly versionId: string
  readonly author: string
  readonly authorId: string | null
  readonly authorName: string
  readonly versionAuthorId: string
  readonly versionAuthorName: string
  readonly date: string
  readonly createdAt: string
  readonly reason: string | null
  readonly ooxmlId?: string
  readonly trackedAuthor?: string
  readonly trackedDate?: string
  readonly restoredFromVersionId?: string
}

export type SentenceBlame = {
  readonly storyPartName: string
  readonly paragraphId: string
  readonly sentenceIndex: number
  readonly text: string
  readonly startOffset: number
  readonly endOffset: number
  readonly resolved: boolean
  readonly changeSource: BlameChangeSource | null
  readonly versionId: string | null
  readonly author: string | null
  readonly authorId: string | null
  readonly authorName: string | null
  readonly date: string | null
  readonly ooxmlId?: string
  readonly attribution: AttributionRecord | null
  readonly refusal?: TrackerRefusal
}

export type ParagraphBlame = {
  readonly storyPartName: string
  readonly paragraphId: string
  readonly sourceParaId?: string
  readonly text: string
  readonly resolved: boolean
  readonly changeSource: BlameChangeSource | null
  readonly versionId: string | null
  readonly author: string | null
  readonly authorId: string | null
  readonly authorName: string | null
  readonly date: string | null
  readonly ooxmlId?: string
  readonly attribution: AttributionRecord | null
  readonly refusal?: TrackerRefusal
  readonly sentences: readonly SentenceBlame[]
}

export type BlamedVersion = {
  readonly versionId: string
  readonly contentHash: string
  readonly restoredFromVersionId?: string
}

export type DocumentBlame = {
  readonly versions: readonly BlamedVersion[]
  readonly latestVersionId: string | null
  readonly paragraphs: readonly ParagraphBlame[]
  readonly sentences: readonly SentenceBlame[]
  readonly refusals: readonly TrackerRefusal[]
}

export type BlameOptions = {
  readonly strict?: boolean
}

type BaseChangeSource = 'initial_version' | 'version_save' | 'restored_version'

type SentenceState = {
  readonly span: SentenceSpan
  readonly resolved: boolean
  readonly attribution: AttributionRecord | null
  readonly refusal?: TrackerRefusal
}

type ParagraphState = {
  readonly storyPartName: string
  readonly paragraph: DocumentParagraphWire
  readonly text: string
  readonly resolved: boolean
  readonly attribution: AttributionRecord | null
  readonly refusal?: TrackerRefusal
  readonly sentences: readonly SentenceState[]
}

type ParagraphMatch = {
  readonly previousIndex: number
  readonly currentIndex: number
  readonly alignment: 'source_para_id' | 'text' | 'similarity'
}

type AlignmentResult = {
  readonly matches: readonly ParagraphMatch[]
  readonly matchByCurrent: ReadonlyMap<number, ParagraphMatch>
  readonly ambiguityByCurrent: ReadonlyMap<
    number,
    'ambiguous_identity' | 'unresolvable_identity'
  >
}

type VersionProcessingContext = {
  readonly meta: DocumentVersionMeta
  readonly source: BaseChangeSource
  readonly restoreOf: string | undefined
  readonly activeChangesByParagraph: ReadonlyMap<
    string,
    readonly DocumentChangeWire[]
  >
  readonly undecidableByParagraph: ReadonlyMap<string, TrackerRefusal>
  readonly recordRefusal: (refusal: TrackerRefusal) => TrackerRefusal
}

function paragraphText(paragraph: DocumentParagraphWire): string {
  return paragraph.runs.map((run) => run.text).join('')
}

function countTexts(texts: readonly string[]): Map<string, number> {
  const counts = new Map<string, number>()
  for (const text of texts) counts.set(text, (counts.get(text) ?? 0) + 1)
  return counts
}

function countValues(
  values: readonly (string | undefined)[],
): Map<string, number> {
  const counts = new Map<string, number>()
  for (const value of values) {
    if (value === undefined) continue
    counts.set(value, (counts.get(value) ?? 0) + 1)
  }
  return counts
}

function paragraphChangeKey(
  storyPartName: string,
  paragraphId: string,
): string {
  return `${storyPartName}\u0000${paragraphId}`
}

function changeIdentityKey(change: DocumentChangeWire): string {
  return change.ooxmlId === undefined
    ? `id:${change.storyPartName}:${change.id}`
    : `ooxml:${change.storyPartName}:${change.ooxmlId}`
}

function makeRefusal(input: {
  readonly code: TrackerRefusalCode
  readonly message: string
  readonly versionId?: string
  readonly partName?: string
  readonly paragraphId?: string
}): TrackerRefusal {
  return {
    code: input.code,
    message: input.message,
    ...(input.versionId === undefined ? {} : { versionId: input.versionId }),
    ...(input.partName === undefined ? {} : { partName: input.partName }),
    ...(input.paragraphId === undefined
      ? {}
      : { paragraphId: input.paragraphId }),
  }
}

function attributionForSource(
  meta: DocumentVersionMeta,
  source: BaseChangeSource,
  restoreOf: string | undefined,
): AttributionRecord {
  return {
    changeSource: source,
    versionId: meta.versionId,
    author: meta.authorName,
    authorId: meta.authorId,
    authorName: meta.authorName,
    versionAuthorId: meta.authorId,
    versionAuthorName: meta.authorName,
    date: meta.createdAt,
    createdAt: meta.createdAt,
    reason: meta.reason,
    ...(restoreOf === undefined ? {} : { restoredFromVersionId: restoreOf }),
  }
}

type ChangeAttributionResult =
  | { readonly ok: true; readonly attribution: AttributionRecord }
  | { readonly ok: false; readonly refusal: TrackerRefusal }

function tryAttributionForChange(
  context: VersionProcessingContext,
  change: DocumentChangeWire,
  paragraphId: string,
): ChangeAttributionResult {
  const trackedAuthor = change.author
  const trackedDate = change.date
  const missing: string[] = []
  if (trackedAuthor === undefined || trackedAuthor.length === 0) {
    missing.push('author')
  }
  if (trackedDate === undefined || trackedDate.length === 0) {
    missing.push('date')
  }
  if (
    trackedAuthor === undefined ||
    trackedAuthor.length === 0 ||
    trackedDate === undefined ||
    trackedDate.length === 0
  ) {
    const refusal = context.recordRefusal(
      makeRefusal({
        code: 'unresolvable_identity',
        message: `Tracked change ${change.id} in ${change.storyPartName} is missing ${missing.join(' and ')} metadata.`,
        versionId: context.meta.versionId,
        partName: change.storyPartName,
        paragraphId: change.paragraphId ?? paragraphId,
      }),
    )
    return { ok: false, refusal }
  }
  const authorId =
    trackedAuthor === context.meta.authorName ? context.meta.authorId : null
  return {
    ok: true,
    attribution: {
      changeSource: 'tracked_change',
      versionId: context.meta.versionId,
      author: trackedAuthor,
      authorId,
      authorName: trackedAuthor,
      versionAuthorId: context.meta.authorId,
      versionAuthorName: context.meta.authorName,
      date: trackedDate,
      createdAt: context.meta.createdAt,
      reason: context.meta.reason,
      ...(change.ooxmlId === undefined ? {} : { ooxmlId: change.ooxmlId }),
      trackedAuthor,
      trackedDate,
    },
  }
}

function changeMatchesText(change: DocumentChangeWire, text: string): boolean {
  if (change.text.length === 0) return false
  return text.includes(change.text) || change.text.includes(text)
}

function selectChangeForSentence(
  changes: readonly DocumentChangeWire[],
  text: string,
): DocumentChangeWire | undefined {
  return changes.find((change) => changeMatchesText(change, text))
}

function alignParagraphsForBlame(
  previousParagraphs: readonly DocumentParagraphWire[],
  previousTexts: readonly string[],
  currentParagraphs: readonly DocumentParagraphWire[],
): AlignmentResult {
  const previousIds = previousParagraphs.map(
    (paragraph) => paragraph.sourceParaId,
  )
  const currentIds = currentParagraphs.map(
    (paragraph) => paragraph.sourceParaId,
  )
  const previousIdCounts = countValues(previousIds)
  const currentIdCounts = countValues(currentIds)
  const previousTextCounts = countTexts(previousTexts)
  const currentTexts = currentParagraphs.map(paragraphText)
  const currentTextCounts = countTexts(currentTexts)

  const ambiguousPrevious = new Set<number>()
  const ambiguousCurrent = new Set<number>()
  for (let index = 0; index < previousIds.length; index += 1) {
    const id = previousIds[index]
    if (id === undefined) continue
    if (
      (previousIdCounts.get(id) ?? 0) > 1 ||
      (currentIdCounts.get(id) ?? 0) > 1
    ) {
      ambiguousPrevious.add(index)
    }
  }
  for (let index = 0; index < currentIds.length; index += 1) {
    const id = currentIds[index]
    if (id === undefined) continue
    if (
      (currentIdCounts.get(id) ?? 0) > 1 ||
      (previousIdCounts.get(id) ?? 0) > 1
    ) {
      ambiguousCurrent.add(index)
    }
  }

  const matches: ParagraphMatch[] = []
  const matchedPrevious = new Set<number>()
  const matchedCurrent = new Set<number>()

  const currentBySourceId = new Map<string, number>()
  for (let index = 0; index < currentIds.length; index += 1) {
    if (ambiguousCurrent.has(index)) continue
    const id = currentIds[index]
    if (id !== undefined) currentBySourceId.set(id, index)
  }
  for (
    let previousIndex = 0;
    previousIndex < previousIds.length;
    previousIndex += 1
  ) {
    if (ambiguousPrevious.has(previousIndex)) continue
    const id = previousIds[previousIndex]
    if (id === undefined) continue
    const currentIndex = currentBySourceId.get(id)
    if (currentIndex === undefined || matchedCurrent.has(currentIndex)) continue
    matches.push({
      previousIndex,
      currentIndex,
      alignment: 'source_para_id',
    })
    matchedPrevious.add(previousIndex)
    matchedCurrent.add(currentIndex)
  }

  const previousByText = new Map<string, number>()
  for (let index = 0; index < previousParagraphs.length; index += 1) {
    if (matchedPrevious.has(index) || ambiguousPrevious.has(index)) continue
    const text = previousTexts[index]
    if ((previousTextCounts.get(text) ?? 0) !== 1) continue
    previousByText.set(text, index)
  }
  const currentByText = new Map<string, number>()
  for (let index = 0; index < currentParagraphs.length; index += 1) {
    if (matchedCurrent.has(index) || ambiguousCurrent.has(index)) continue
    const text = currentTexts[index]
    if ((currentTextCounts.get(text) ?? 0) !== 1) continue
    currentByText.set(text, index)
  }
  for (const [text, previousIndex] of previousByText) {
    const currentIndex = currentByText.get(text)
    if (currentIndex === undefined || matchedCurrent.has(currentIndex)) continue
    matches.push({ previousIndex, currentIndex, alignment: 'text' })
    matchedPrevious.add(previousIndex)
    matchedCurrent.add(currentIndex)
  }

  const similarity = alignSimilarityMatches({
    fromParagraphs: previousParagraphs.map((paragraph, index) => ({
      text: previousTexts[index] ?? paragraphText(paragraph),
      ...(paragraph.styleId === undefined
        ? {}
        : { styleId: paragraph.styleId }),
    })),
    toParagraphs: currentParagraphs.map((paragraph, index) => ({
      text: currentTexts[index] ?? paragraphText(paragraph),
      ...(paragraph.styleId === undefined
        ? {}
        : { styleId: paragraph.styleId }),
    })),
    matches: matches.map((match) => ({
      fromIndex: match.previousIndex,
      toIndex: match.currentIndex,
    })),
    matchedFrom: matchedPrevious,
    matchedTo: matchedCurrent,
    excludedFrom: ambiguousPrevious,
    excludedTo: ambiguousCurrent,
  })
  const ambiguousSimilarityCurrent = similarity.ambiguousTo
  for (const match of similarity.matches) {
    matches.push({
      previousIndex: match.fromIndex,
      currentIndex: match.toIndex,
      alignment: 'similarity',
    })
    matchedPrevious.add(match.fromIndex)
    matchedCurrent.add(match.toIndex)
  }

  const matchByCurrent = new Map<number, ParagraphMatch>()
  for (const match of matches) matchByCurrent.set(match.currentIndex, match)

  let unmatchedPrevious = 0
  for (let index = 0; index < previousParagraphs.length; index += 1) {
    if (!matchedPrevious.has(index)) unmatchedPrevious += 1
  }

  const ambiguityByCurrent = new Map<
    number,
    'ambiguous_identity' | 'unresolvable_identity'
  >()
  for (let index = 0; index < currentParagraphs.length; index += 1) {
    if (matchedCurrent.has(index)) continue
    if (ambiguousCurrent.has(index) || ambiguousSimilarityCurrent.has(index)) {
      ambiguityByCurrent.set(index, 'ambiguous_identity')
      continue
    }
    const text = currentTexts[index]
    if (
      (currentTextCounts.get(text) ?? 0) > 1 ||
      (previousTextCounts.get(text) ?? 0) > 1
    ) {
      ambiguityByCurrent.set(index, 'ambiguous_identity')
      continue
    }
    if (currentIds[index] === undefined && unmatchedPrevious > 0) {
      ambiguityByCurrent.set(index, 'unresolvable_identity')
    }
  }

  return { matches, matchByCurrent, ambiguityByCurrent }
}

function copySentenceState(
  span: SentenceSpan,
  previous: SentenceState,
): SentenceState {
  return {
    span,
    resolved: previous.resolved,
    attribution: previous.attribution,
    ...(previous.refusal === undefined ? {} : { refusal: previous.refusal }),
  }
}

function unresolvedParagraphState(
  storyPartName: string,
  paragraph: DocumentParagraphWire,
  text: string,
  spans: readonly SentenceSpan[],
  refusal: TrackerRefusal,
): ParagraphState {
  return {
    storyPartName,
    paragraph,
    text,
    resolved: false,
    attribution: null,
    refusal,
    sentences: spans.map((span) => ({
      span,
      resolved: false,
      attribution: null,
      refusal,
    })),
  }
}

function sentenceAttributionState(
  context: VersionProcessingContext,
  usableChanges: readonly DocumentChangeWire[],
  span: SentenceSpan,
  baseAttribution: AttributionRecord,
  paragraphId: string,
): SentenceState {
  if (context.source === 'restored_version' || usableChanges.length === 0) {
    return { span, resolved: true, attribution: baseAttribution }
  }
  const matched = selectChangeForSentence(usableChanges, span.text)
  if (!matched) {
    return { span, resolved: true, attribution: baseAttribution }
  }
  const attempt = tryAttributionForChange(context, matched, paragraphId)
  if (!attempt.ok) {
    return {
      span,
      resolved: false,
      attribution: null,
      refusal: attempt.refusal,
    }
  }
  return { span, resolved: true, attribution: attempt.attribution }
}

function paragraphStateFrom(
  storyPartName: string,
  paragraph: DocumentParagraphWire,
  text: string,
  sentences: readonly SentenceState[],
  attribution: AttributionRecord | null,
  refusal: TrackerRefusal | undefined,
): ParagraphState {
  return {
    storyPartName,
    paragraph,
    text,
    resolved: refusal === undefined,
    attribution: refusal === undefined ? attribution : null,
    ...(refusal === undefined ? {} : { refusal }),
    sentences,
  }
}

function processParagraph(
  storyPartName: string,
  paragraph: DocumentParagraphWire,
  index: number,
  previousStates: readonly ParagraphState[],
  alignment: AlignmentResult,
  context: VersionProcessingContext,
): ParagraphState {
  const text = paragraphText(paragraph)
  const spans = splitParagraphSentences(text)
  const key = paragraphChangeKey(storyPartName, paragraph.id)
  const undecidableRefusal = context.undecidableByParagraph.get(key)
  const usableChanges = context.activeChangesByParagraph.get(key) ?? []
  const baseAttribution = attributionForSource(
    context.meta,
    context.source,
    context.restoreOf,
  )
  const resolveState = (
    state: ParagraphState,
    refusal: TrackerRefusal | undefined = undecidableRefusal,
  ): ParagraphState => {
    if (refusal === undefined) return state
    return unresolvedParagraphState(
      storyPartName,
      paragraph,
      text,
      spans,
      refusal,
    )
  }

  const match = alignment.matchByCurrent.get(index)
  if (match) {
    const previous = previousStates[match.previousIndex]
    if (!previous.resolved) {
      const refusal =
        previous.refusal ??
        context.recordRefusal(
          makeRefusal({
            code: 'unresolvable_identity',
            message: `Paragraph ${paragraph.id} has an unresolved previous attribution.`,
            versionId: context.meta.versionId,
            partName: storyPartName,
            paragraphId: paragraph.id,
          }),
        )
      context.recordRefusal(refusal)
      return resolveState(
        unresolvedParagraphState(
          storyPartName,
          paragraph,
          text,
          spans,
          refusal,
        ),
      )
    }

    if (previous.text === text) {
      const activeMatches =
        context.source === 'restored_version' ? [] : usableChanges
      let paragraphAttribution: AttributionRecord | null =
        previous.attribution ?? baseAttribution
      let paragraphRefusal: TrackerRefusal | undefined
      if (activeMatches.length > 0) {
        const attempt = tryAttributionForChange(
          context,
          activeMatches[0],
          paragraph.id,
        )
        if (attempt.ok) paragraphAttribution = attempt.attribution
        else {
          paragraphAttribution = null
          paragraphRefusal = attempt.refusal
        }
      }
      const sentences: SentenceState[] = spans.map((span, sentenceIndex) => {
        const previousSentence = previous.sentences[sentenceIndex]
        if (previousSentence && !previousSentence.resolved) {
          return copySentenceState(span, previousSentence)
        }
        const matchedChange = selectChangeForSentence(activeMatches, span.text)
        if (matchedChange) {
          const attempt = tryAttributionForChange(
            context,
            matchedChange,
            paragraph.id,
          )
          if (!attempt.ok) {
            return {
              span,
              resolved: false,
              attribution: null,
              refusal: attempt.refusal,
            }
          }
          return { span, resolved: true, attribution: attempt.attribution }
        }
        if (previousSentence) return copySentenceState(span, previousSentence)
        return { span, resolved: true, attribution: baseAttribution }
      })
      return resolveState(
        paragraphStateFrom(
          storyPartName,
          paragraph,
          text,
          sentences,
          paragraphAttribution,
          paragraphRefusal,
        ),
      )
    }

    const oldSentenceCounts = countTexts(
      previous.sentences.map((sentence) => sentence.span.text),
    )
    const newSentenceCounts = countTexts(spans.map((span) => span.text))
    const sentences: SentenceState[] = spans.map((span) => {
      const oldCount = oldSentenceCounts.get(span.text) ?? 0
      const newCount = newSentenceCounts.get(span.text) ?? 0
      if (oldCount > 0 && newCount > 1) {
        const refusal = context.recordRefusal(
          makeRefusal({
            code: 'ambiguous_identity',
            message: `Sentence ${span.index} in paragraph ${paragraph.id} matches multiple sentences.`,
            versionId: context.meta.versionId,
            partName: storyPartName,
            paragraphId: paragraph.id,
          }),
        )
        return { span, resolved: false, attribution: null, refusal }
      }
      if (oldCount === 1) {
        const previousSentence = previous.sentences.find(
          (candidate) => candidate.span.text === span.text,
        )
        if (previousSentence) {
          if (previousSentence.resolved) {
            const matchedChange =
              context.source === 'restored_version'
                ? undefined
                : selectChangeForSentence(usableChanges, span.text)
            if (matchedChange) {
              const attempt = tryAttributionForChange(
                context,
                matchedChange,
                paragraph.id,
              )
              if (!attempt.ok) {
                return {
                  span,
                  resolved: false,
                  attribution: null,
                  refusal: attempt.refusal,
                }
              }
              return { span, resolved: true, attribution: attempt.attribution }
            }
          }
          return copySentenceState(span, previousSentence)
        }
      }
      if (oldCount > 1) {
        const refusal = context.recordRefusal(
          makeRefusal({
            code: 'ambiguous_identity',
            message: `Sentence ${span.index} in paragraph ${paragraph.id} matches multiple previous sentences.`,
            versionId: context.meta.versionId,
            partName: storyPartName,
            paragraphId: paragraph.id,
          }),
        )
        return { span, resolved: false, attribution: null, refusal }
      }
      return sentenceAttributionState(
        context,
        usableChanges,
        span,
        baseAttribution,
        paragraph.id,
      )
    })
    const activeForParagraph =
      context.source === 'restored_version' ? [] : usableChanges
    let paragraphAttribution: AttributionRecord | null = baseAttribution
    let paragraphRefusal: TrackerRefusal | undefined
    if (activeForParagraph.length > 0) {
      const attempt = tryAttributionForChange(
        context,
        activeForParagraph[0],
        paragraph.id,
      )
      if (attempt.ok) paragraphAttribution = attempt.attribution
      else {
        paragraphAttribution = null
        paragraphRefusal = attempt.refusal
      }
    }
    return resolveState(
      paragraphStateFrom(
        storyPartName,
        paragraph,
        text,
        sentences,
        paragraphAttribution,
        paragraphRefusal,
      ),
    )
  }

  const ambiguityCode = alignment.ambiguityByCurrent.get(index)
  if (ambiguityCode !== undefined) {
    const refusal = context.recordRefusal(
      makeRefusal({
        code: ambiguityCode,
        message:
          ambiguityCode === 'ambiguous_identity'
            ? `Paragraph ${paragraph.id} has an ambiguous identity across versions.`
            : `Paragraph ${paragraph.id} could not be matched to the previous version.`,
        versionId: context.meta.versionId,
        partName: storyPartName,
        paragraphId: paragraph.id,
      }),
    )
    return resolveState(
      unresolvedParagraphState(storyPartName, paragraph, text, spans, refusal),
    )
  }

  const sentences: SentenceState[] = spans.map((span) =>
    sentenceAttributionState(
      context,
      usableChanges,
      span,
      baseAttribution,
      paragraph.id,
    ),
  )
  const activeForParagraph =
    context.source === 'restored_version' ? [] : usableChanges
  let paragraphAttribution: AttributionRecord | null = baseAttribution
  let paragraphRefusal: TrackerRefusal | undefined
  if (activeForParagraph.length > 0) {
    const attempt = tryAttributionForChange(
      context,
      activeForParagraph[0],
      paragraph.id,
    )
    if (attempt.ok) paragraphAttribution = attempt.attribution
    else {
      paragraphAttribution = null
      paragraphRefusal = attempt.refusal
    }
  }
  return resolveState(
    paragraphStateFrom(
      storyPartName,
      paragraph,
      text,
      sentences,
      paragraphAttribution,
      paragraphRefusal,
    ),
  )
}

function processStory(
  story: DocumentStoryWire,
  previousStates: readonly ParagraphState[],
  context: VersionProcessingContext,
): readonly ParagraphState[] {
  const previousParagraphs = previousStates.map((state) => state.paragraph)
  const previousTexts = previousStates.map((state) => state.text)
  const alignment = alignParagraphsForBlame(
    previousParagraphs,
    previousTexts,
    story.paragraphs,
  )
  return story.paragraphs.map((paragraph, index) =>
    processParagraph(
      story.partName,
      paragraph,
      index,
      previousStates,
      alignment,
      context,
    ),
  )
}

function undecidableRefusalForChange(
  change: DocumentChangeWire,
  meta: DocumentVersionMeta,
): TrackerRefusal {
  const undecidable = change.undecidable ?? 'unsupported-move'
  return makeRefusal({
    code:
      undecidable === 'missing-property-snapshot'
        ? 'missing_property_snapshot'
        : 'unsupported_construct',
    message: `Tracked change ${change.id} in ${change.storyPartName} cannot be resolved (${undecidable}).`,
    versionId: meta.versionId,
    partName: change.storyPartName,
    ...(change.paragraphId === undefined
      ? {}
      : { paragraphId: change.paragraphId }),
  })
}

async function parseSnapshotForBlame(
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

export async function blameVersionChain(
  snapshots: readonly DocumentVersionSnapshot[],
  options: BlameOptions = {},
): Promise<DocumentBlame> {
  if (snapshots.length === 0) {
    return {
      versions: [],
      latestVersionId: null,
      paragraphs: [],
      sentences: [],
      refusals: [],
    }
  }

  const report = verifyVersionChain(snapshots.map((snapshot) => snapshot.meta))
  if (!report.isValid) {
    const first = report.issues[0]
    if (first) throw new TrackerRefusalError(first)
    throw new TrackerRefusalError(
      'invalid_lineage',
      'The document version history is invalid.',
    )
  }

  const snapshotById = new Map<string, DocumentVersionSnapshot>()
  for (const snapshot of snapshots) {
    snapshotById.set(snapshot.meta.versionId, snapshot)
  }
  const orderedSnapshots: DocumentVersionSnapshot[] = []
  for (const meta of report.ordered) {
    const snapshot = snapshotById.get(meta.versionId)
    if (!snapshot) {
      throw new TrackerRefusalError(
        'version_not_found',
        `Version ${meta.versionId} was not found in the supplied snapshots.`,
        { versionId: meta.versionId },
      )
    }
    orderedSnapshots.push(snapshot)
  }

  for (const snapshot of orderedSnapshots) {
    await verifySnapshotIntegrity(snapshot)
  }

  const restoredFrom = new Map<string, string>()
  for (const meta of report.ordered) {
    if (meta.restoredFromVersionId !== undefined) {
      restoredFrom.set(meta.versionId, meta.restoredFromVersionId)
    }
  }

  const refusals: TrackerRefusal[] = []
  const refusalKeys = new Set<string>()
  const recordRefusal = (refusal: TrackerRefusal): TrackerRefusal => {
    if (options.strict) throw new TrackerRefusalError(refusal)
    const key = JSON.stringify([
      refusal.code,
      refusal.message,
      refusal.versionId ?? null,
      refusal.partName ?? null,
      refusal.paragraphId ?? null,
    ])
    if (!refusalKeys.has(key)) {
      refusalKeys.add(key)
      refusals.push(refusal)
    }
    return refusal
  }

  let previousModel: OoxmlDocument['model'] | undefined
  let previousStatesByStory = new Map<string, readonly ParagraphState[]>()
  const modelsByVersion = new Map<string, OoxmlDocument['model']>()
  const statesByVersion = new Map<
    string,
    Map<string, readonly ParagraphState[]>
  >()
  let versionIndex = 0

  for (const snapshot of orderedSnapshots) {
    const document = await parseSnapshotForBlame(snapshot)
    const meta = snapshot.meta
    const restoreOf = restoredFrom.get(meta.versionId)
    const source: BaseChangeSource =
      restoreOf !== undefined
        ? 'restored_version'
        : versionIndex === 0
          ? 'initial_version'
          : 'version_save'
    const baselineModel =
      restoreOf === undefined ? previousModel : modelsByVersion.get(restoreOf)
    const baselineStatesByStory =
      restoreOf === undefined
        ? previousStatesByStory
        : (statesByVersion.get(restoreOf) ?? new Map())

    const previousChangeKeys = new Set(
      (baselineModel?.changes ?? []).map(changeIdentityKey),
    )
    const activeChangesByParagraph = new Map<string, DocumentChangeWire[]>()
    const undecidableByParagraph = new Map<string, TrackerRefusal>()
    for (const change of document.model.changes) {
      const key =
        change.paragraphId === undefined
          ? undefined
          : paragraphChangeKey(change.storyPartName, change.paragraphId)
      if (change.undecidable !== undefined) {
        const refusal = recordRefusal(undecidableRefusalForChange(change, meta))
        if (key !== undefined && !undecidableByParagraph.has(key)) {
          undecidableByParagraph.set(key, refusal)
        }
      } else if (
        key !== undefined &&
        !previousChangeKeys.has(changeIdentityKey(change))
      ) {
        const existing = activeChangesByParagraph.get(key)
        if (existing) existing.push(change)
        else activeChangesByParagraph.set(key, [change])
      }
    }

    const context: VersionProcessingContext = {
      meta,
      source,
      restoreOf,
      activeChangesByParagraph,
      undecidableByParagraph,
      recordRefusal,
    }
    const nextStatesByStory = new Map<string, readonly ParagraphState[]>()
    for (const story of document.model.stories) {
      nextStatesByStory.set(
        story.partName,
        processStory(
          story,
          baselineStatesByStory.get(story.partName) ?? [],
          context,
        ),
      )
    }
    statesByVersion.set(meta.versionId, nextStatesByStory)
    modelsByVersion.set(meta.versionId, document.model)
    previousStatesByStory = nextStatesByStory
    previousModel = document.model
    versionIndex += 1
  }

  const paragraphs: ParagraphBlame[] = []
  for (const states of previousStatesByStory.values()) {
    for (const state of states) {
      const sentences: SentenceBlame[] = state.sentences.map((sentence) => {
        const attribution = sentence.attribution
        return {
          storyPartName: state.storyPartName,
          paragraphId: state.paragraph.id,
          sentenceIndex: sentence.span.index,
          text: sentence.span.text,
          startOffset: sentence.span.startOffset,
          endOffset: sentence.span.endOffset,
          resolved: sentence.resolved,
          changeSource: attribution?.changeSource ?? null,
          versionId: attribution?.versionId ?? null,
          author: attribution?.author ?? null,
          authorId: attribution?.authorId ?? null,
          authorName: attribution?.authorName ?? null,
          date: attribution?.date ?? null,
          ...(attribution?.ooxmlId === undefined
            ? {}
            : { ooxmlId: attribution.ooxmlId }),
          attribution,
          ...(sentence.refusal === undefined
            ? {}
            : { refusal: sentence.refusal }),
        }
      })
      const attribution = state.attribution
      paragraphs.push({
        storyPartName: state.storyPartName,
        paragraphId: state.paragraph.id,
        ...(state.paragraph.sourceParaId === undefined
          ? {}
          : { sourceParaId: state.paragraph.sourceParaId }),
        text: state.text,
        resolved: state.resolved,
        changeSource: attribution?.changeSource ?? null,
        versionId: attribution?.versionId ?? null,
        author: attribution?.author ?? null,
        authorId: attribution?.authorId ?? null,
        authorName: attribution?.authorName ?? null,
        date: attribution?.date ?? null,
        ...(attribution?.ooxmlId === undefined
          ? {}
          : { ooxmlId: attribution.ooxmlId }),
        attribution,
        ...(state.refusal === undefined ? {} : { refusal: state.refusal }),
        sentences,
      })
    }
  }
  const sentences = paragraphs.flatMap((paragraph) => paragraph.sentences)
  const versions: BlamedVersion[] = report.ordered.map((meta) => {
    const restored = restoredFrom.get(meta.versionId)
    return {
      versionId: meta.versionId,
      contentHash: meta.contentHash,
      ...(restored === undefined ? {} : { restoredFromVersionId: restored }),
    }
  })

  return {
    versions,
    latestVersionId: report.ordered.at(-1)?.versionId ?? null,
    paragraphs,
    sentences,
    refusals,
  }
}
