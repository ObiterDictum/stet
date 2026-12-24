import { compareDocuments, type ParagraphComparison } from './compare'
import type {
  DocumentFormat,
  TrackedDocument,
  TrackedDocumentViews,
  TrackedParagraph,
  TrackedRevision,
  TrackedStory,
} from './model'
import { tokenizeSimilarityText } from './similarity'
import type { VersionMeta } from './storage'

/** Below this score the returned file may not come from this document. */
export const RETURNED_DRAFT_LIKELY_SCORE = 0.5

export type ReviewReturnedDraftInput = {
  readonly documentId: string
  readonly bytes: Uint8Array
  /** The version that was sent out. Worked out from the content if omitted. */
  readonly baseVersionId?: string
}

export type ReturnedDraftCandidate = {
  readonly versionId: string
  /** 0 to 1, comparing the text underneath any revision marks. */
  readonly score: number
}

export type ReturnedDraftBase = {
  readonly versionId: string
  /**
   * `exact`: byte-identical to a stored version. `chosen`: named by the
   * caller. `likely` and `uncertain`: worked out from the content.
   */
  readonly match: 'exact' | 'chosen' | 'likely' | 'uncertain'
  readonly score: number
  /** Another version matches equally well, so the choice should be confirmed. */
  readonly ambiguous: boolean
  /** Every version, best match first. */
  readonly candidates: readonly ReturnedDraftCandidate[]
}

export type ReturnedDraftOverlap = {
  readonly storyPartName: string
  readonly baseText: string
  readonly returnedText: string
  readonly latestText: string
}

export type ReturnedDraftMove = {
  readonly storyPartName: string
  readonly text: string
}

export type ReturnedDraftReview = {
  readonly documentId: string
  readonly contentHash: string
  readonly base: ReturnedDraftBase
  readonly latestVersionId: string
  /** Revision marks that were not in the version sent out. */
  readonly trackedChanges: readonly TrackedRevision[]
  /** Marks in the version sent out that are missing or altered. */
  readonly settledChanges: readonly TrackedRevision[]
  /** Text or style differences that no revision mark accounts for. */
  readonly untrackedChanges: readonly ParagraphComparison[]
  /** Paragraphs in a different place that no revision mark accounts for. */
  readonly untrackedMoves: readonly ReturnedDraftMove[]
  /** Paragraphs changed differently here and in later versions. */
  readonly overlaps: readonly ReturnedDraftOverlap[]
  /** Marks that could not be applied. */
  readonly unresolved: readonly TrackedRevision[]
  /** False when `unresolved` means untracked changes may have been missed. */
  readonly complete: boolean
}

export type ReviewableVersion = {
  readonly meta: VersionMeta
  readonly views: TrackedDocumentViews
}

export async function readDocumentViews(
  format: DocumentFormat,
  bytes: Uint8Array,
): Promise<TrackedDocumentViews> {
  if (format.readViews) return format.readViews(bytes)
  const document = await format.read(bytes)
  return {
    original: document,
    current: document,
    revisions: document.changes,
    unresolved: document.changes,
  }
}

function counted(items: readonly string[]): Map<string, number> {
  const counts = new Map<string, number>()
  for (const item of items) counts.set(item, (counts.get(item) ?? 0) + 1)
  return counts
}

function dice(left: readonly string[], right: readonly string[]): number {
  if (left.length + right.length === 0) return 1
  const counts = counted(left)
  let shared = 0
  for (const item of right) {
    const remaining = counts.get(item) ?? 0
    if (remaining === 0) continue
    counts.set(item, remaining - 1)
    shared += 1
  }
  return (2 * shared) / (left.length + right.length)
}

function paragraphTexts(document: TrackedDocument): string[] {
  return document.stories.flatMap((story) =>
    story.paragraphs
      .map((paragraph) => paragraph.text.trim())
      .filter((text) => text.length > 0),
  )
}

function textScore(left: TrackedDocument, right: TrackedDocument): number {
  const leftTexts = paragraphTexts(left)
  const rightTexts = paragraphTexts(right)
  const words = dice(
    leftTexts.flatMap(tokenizeSimilarityText),
    rightTexts.flatMap(tokenizeSimilarityText),
  )
  return (dice(leftTexts, rightTexts) + words) / 2
}

/** Editors renumber marks on save, so identity comes from what a mark says. */
function revisionKey(revision: TrackedRevision): string {
  return JSON.stringify([
    revision.kind,
    revision.sourceElement ?? null,
    revision.author ?? null,
    revision.date?.slice(0, 16) ?? null,
    revision.text,
  ])
}

/** Marks in `items` beyond those also present in `others`. */
function revisionsBeyond(
  items: readonly TrackedRevision[],
  others: readonly TrackedRevision[],
): TrackedRevision[] {
  const counts = counted(others.map(revisionKey))
  return items.filter((item) => {
    const key = revisionKey(item)
    const remaining = counts.get(key) ?? 0
    if (remaining === 0) return true
    counts.set(key, remaining - 1)
    return false
  })
}

function rankVersions(
  returned: TrackedDocumentViews,
  versions: readonly ReviewableVersion[],
) {
  return versions
    .map((version, index) => {
      const missing = revisionsBeyond(
        version.views.revisions,
        returned.revisions,
      ).length
      return {
        version,
        index,
        score: textScore(version.views.original, returned.original),
        missing,
        kept: version.views.revisions.length - missing,
      }
    })
    .sort(
      (left, right) =>
        right.score - left.score ||
        left.missing - right.missing ||
        right.kept - left.kept ||
        right.index - left.index,
    )
}

function storyText(story: TrackedStory): string {
  return story.paragraphs.map((paragraph) => paragraph.text).join('\n')
}

function isBlank(story: TrackedStory): boolean {
  return storyText(story).trim() === ''
}

/**
 * Stories are compared by id, but editors rename header and footer parts on
 * save, and add blank ones. Pairs each story with a base story of the same kind:
 * same text first, then same id, then order, leaving a blank one paired with
 * one that has text until last. Comments are discussion, not document text.
 */
function alignStories(
  base: TrackedDocument,
  other: TrackedDocument,
): [TrackedDocument, TrackedDocument] {
  const text = (document: TrackedDocument) =>
    document.stories.filter((story) => story.kind !== 'comments')
  const available = [...text(base)]
  const ids = new Map<TrackedStory, string>()
  const passes: ((story: TrackedStory, candidate: TrackedStory) => boolean)[] =
    [
      (story, candidate) =>
        story.id === candidate.id && storyText(story) === storyText(candidate),
      (story, candidate) => storyText(story) === storyText(candidate),
      (story, candidate) =>
        story.id === candidate.id && isBlank(story) === isBlank(candidate),
      (story, candidate) => isBlank(story) === isBlank(candidate),
      (story, candidate) => story.id === candidate.id,
      () => true,
    ]
  for (const matches of passes) {
    for (const story of text(other)) {
      if (ids.has(story)) continue
      const index = available.findIndex(
        (candidate) =>
          candidate.kind === story.kind && matches(story, candidate),
      )
      if (index < 0) continue
      ids.set(story, available[index]!.id)
      available.splice(index, 1)
    }
  }
  const only = (document: TrackedDocument, stories: TrackedStory[]) => ({
    ...document,
    stories,
  })
  return [
    only(base, text(base)),
    only(
      other,
      text(other).map((story) => ({
        ...story,
        id: ids.get(story) ?? `added:${story.id}`,
      })),
    ),
  ]
}

const MAX_ALIGNMENT_CELLS = 16_000_000

/** Longest run of paragraphs with identical text, in order, as index pairs. */
export function identicalInOrder(
  base: readonly Pick<TrackedParagraph, 'text'>[],
  other: readonly Pick<TrackedParagraph, 'text'>[],
): [number, number][] {
  const pairs: [number, number][] = []
  const same = (left: number, right: number) =>
    base[left]?.text === other[right]?.text
  let start = 0
  while (start < base.length && start < other.length && same(start, start)) {
    pairs.push([start, start])
    start += 1
  }
  let baseEnd = base.length
  let otherEnd = other.length
  while (
    baseEnd > start &&
    otherEnd > start &&
    same(baseEnd - 1, otherEnd - 1)
  ) {
    baseEnd -= 1
    otherEnd -= 1
    pairs.push([baseEnd, otherEnd])
  }
  const rows = baseEnd - start
  const width = otherEnd - start + 1
  if (rows * width > MAX_ALIGNMENT_CELLS) return pairs
  const lengths = new Uint32Array((rows + 1) * width)
  const at = (row: number, column: number) => lengths[row * width + column] ?? 0
  for (let row = rows - 1; row >= 0; row -= 1) {
    for (let column = width - 2; column >= 0; column -= 1) {
      lengths[row * width + column] = same(start + row, start + column)
        ? at(row + 1, column + 1) + 1
        : Math.max(at(row + 1, column), at(row, column + 1))
    }
  }
  let row = 0
  let column = 0
  while (row < rows && column < width - 1) {
    if (same(start + row, start + column)) {
      pairs.push([start + row, start + column])
      row += 1
      column += 1
    } else if (at(row + 1, column) >= at(row, column + 1)) row += 1
    else column += 1
  }
  return pairs
}

/**
 * The comparison between versions leaves repeated text unmatched rather than
 * guess whose it is. Here that would report every blank line and "[Reserved]"
 * as a change, so identical paragraphs are paired in order first.
 */
function pairParagraphs(
  base: TrackedStory,
  other: TrackedStory,
): { base: TrackedStory; other: TrackedStory; moved: string[] } {
  const baseIds = new Map<number, string>()
  const otherIds = new Map<number, string>()
  for (const [left, right] of identicalInOrder(
    base.paragraphs,
    other.paragraphs,
  )) {
    baseIds.set(left, `same:${String(left)}`)
    otherIds.set(right, `same:${String(left)}`)
  }
  const withIds = (story: TrackedStory, ids: ReadonlyMap<number, string>) => ({
    ...story,
    paragraphs: story.paragraphs.map(({ sourceId, ...paragraph }, index) => {
      const id =
        ids.get(index) ??
        (sourceId === undefined ? undefined : `source:${sourceId}`)
      return id === undefined ? paragraph : { ...paragraph, sourceId: id }
    }),
  })
  const elsewhere = counted(
    base.paragraphs
      .filter((_, index) => !baseIds.has(index))
      .map((paragraph) => paragraph.text),
  )
  const moved = other.paragraphs.flatMap(({ text }, index) => {
    const remaining = elsewhere.get(text) ?? 0
    if (otherIds.has(index) || text.trim() === '' || remaining === 0) return []
    elsewhere.set(text, remaining - 1)
    return [text]
  })
  return {
    base: withIds(base, baseIds),
    other: withIds(other, otherIds),
    moved,
  }
}

function documentChanges(
  base: TrackedDocument,
  other: TrackedDocument,
): { changes: ParagraphComparison[]; moves: ReturnedDraftMove[] } {
  const [left, right] = alignStories(base, other)
  const moves: ReturnedDraftMove[] = []
  const baseStories = [...left.stories]
  const otherStories = right.stories.map((story) => {
    const index = baseStories.findIndex((item) => item.id === story.id)
    const counterpart = baseStories[index]
    if (counterpart === undefined) return story
    const paired = pairParagraphs(counterpart, story)
    baseStories[index] = paired.base
    for (const text of paired.moved) {
      moves.push({ storyPartName: story.id, text })
    }
    return paired.other
  })
  const comparison = compareDocuments(
    { ...left, stories: baseStories },
    { ...right, stories: otherStories },
  )
  const movedTexts = new Set(moves.map((move) => move.text))
  const changes = comparison.paragraphs
    .filter(
      (paragraph) =>
        paragraph.kind !== 'unchanged' &&
        (paragraph.fromText.trim() !== '' || paragraph.toText.trim() !== '') &&
        !(
          (paragraph.kind === 'added' || paragraph.kind === 'removed') &&
          movedTexts.has(paragraph.text)
        ),
    )
    .map(({ sourceParaId: _pairing, ...paragraph }) => paragraph)
  return { changes, moves }
}

function findOverlaps(
  base: TrackedDocument,
  returned: TrackedDocument,
  latest: TrackedDocument,
): ReturnedDraftOverlap[] {
  const keyOf = (change: ParagraphComparison) =>
    `${change.storyPartName}\n${String(change.fromParagraphId)}`
  const later = new Map(
    documentChanges(base, latest)
      .changes.filter((change) => change.fromParagraphId !== null)
      .map((change) => [keyOf(change), change]),
  )
  return documentChanges(base, returned).changes.flatMap((change) => {
    const ours =
      change.fromParagraphId === null ? undefined : later.get(keyOf(change))
    if (ours === undefined) return []
    if (ours.toText === change.toText) return []
    if (ours.toText === ours.fromText || change.toText === change.fromText) {
      return []
    }
    return [
      {
        storyPartName: change.storyPartName,
        baseText: change.fromText,
        returnedText: change.toText,
        latestText: ours.toText,
      },
    ]
  })
}

/** Finds the version a returned file came from, in an oldest-first history. */
export function findDraftBase(input: {
  readonly contentHash: string
  readonly returned: TrackedDocumentViews
  readonly versions: readonly ReviewableVersion[]
  readonly baseVersionId?: string
}): { readonly version: ReviewableVersion; readonly base: ReturnedDraftBase } {
  const ranked = rankVersions(input.returned, input.versions)
  const chosen = ranked.find(
    ({ version }) => version.meta.versionId === input.baseVersionId,
  )
  const exact = ranked.find(
    ({ version }) => version.meta.contentHash === input.contentHash,
  )
  const best = chosen ?? exact ?? ranked[0]
  if (best === undefined) {
    throw new Error('A returned draft needs at least one version to review.')
  }
  return {
    version: best.version,
    base: {
      versionId: best.version.meta.versionId,
      match: chosen
        ? 'chosen'
        : exact
          ? 'exact'
          : best.score >= RETURNED_DRAFT_LIKELY_SCORE
            ? 'likely'
            : 'uncertain',
      score: best.score,
      ambiguous:
        !chosen &&
        !exact &&
        ranked.some(
          (other) =>
            other !== best &&
            other.score === best.score &&
            other.missing === best.missing &&
            other.kept === best.kept,
        ),
      candidates: ranked.map(({ version, score }) => ({
        versionId: version.meta.versionId,
        score,
      })),
    },
  }
}

/** Reviews a returned file against a non-empty, oldest-first history. */
export function reviewAgainstVersions(input: {
  readonly documentId: string
  readonly contentHash: string
  readonly returned: TrackedDocumentViews
  readonly versions: readonly ReviewableVersion[]
  readonly baseVersionId?: string
}): ReturnedDraftReview {
  const { returned, versions } = input
  const latest = versions.at(-1)
  if (latest === undefined) {
    throw new Error('A returned draft needs at least one version to review.')
  }
  const found = findDraftBase(input)
  const base = found.version.views
  const untracked = documentChanges(base.original, returned.original)
  const unresolved = [...returned.unresolved, ...base.unresolved]
  return {
    documentId: input.documentId,
    contentHash: input.contentHash,
    base: found.base,
    latestVersionId: latest.meta.versionId,
    trackedChanges: revisionsBeyond(returned.revisions, base.revisions),
    settledChanges: revisionsBeyond(base.revisions, returned.revisions),
    untrackedChanges: untracked.changes,
    untrackedMoves: untracked.moves,
    overlaps: findOverlaps(
      base.current,
      returned.current,
      latest.views.current,
    ),
    unresolved,
    complete: unresolved.length === 0,
  }
}
