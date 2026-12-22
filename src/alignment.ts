import type { TrackedParagraph } from './model'
import {
  alignSimilarityMatches,
  matchMovedParagraphs,
  tokenSimilarity,
} from './similarity'

export type AlignedBy = 'source_para_id' | 'text' | 'similarity'

export type AlignedPair = {
  readonly fromIndex: number
  readonly toIndex: number
  readonly alignment: AlignedBy
}

export type Alignment = {
  readonly matches: readonly AlignedPair[]
  readonly matchedFrom: ReadonlySet<number>
  readonly matchedTo: ReadonlySet<number>
  /** Unmatched later paragraphs that might be earlier ones. */
  readonly ambiguityByTo: ReadonlyMap<
    number,
    'ambiguous_identity' | 'unresolvable_identity'
  >
}

/** Below this, a paragraph with the same id has mostly other wording. */
const TRUSTED_ID_SIMILARITY = 0.5
/** How much closer in wording a neighbour has to be to be preferred. */
const CLEARLY_CLOSER = 0.2

function countBy(
  paragraphs: readonly TrackedParagraph[],
  key: (paragraph: TrackedParagraph) => string | undefined,
): Map<string, number> {
  const counts = new Map<string, number>()
  for (const paragraph of paragraphs) {
    const value = key(paragraph)
    if (value !== undefined) counts.set(value, (counts.get(value) ?? 0) + 1)
  }
  return counts
}

const sourceIdOf = (paragraph: TrackedParagraph) => paragraph.sourceId
const textOf = (paragraph: TrackedParagraph) => paragraph.text
const isBlank = (text: string) => text.trim() === ''

/** Pairs the paragraphs of two copies that are byte for byte the same. */
export function alignIdentical(
  from: readonly TrackedParagraph[],
  to: readonly TrackedParagraph[],
): Alignment {
  const matches = from.slice(0, to.length).map((paragraph, index) => ({
    fromIndex: index,
    toIndex: index,
    alignment:
      paragraph.sourceId !== undefined &&
      paragraph.sourceId === to[index]?.sourceId
        ? ('source_para_id' as const)
        : ('text' as const),
  }))
  const matched = new Set(matches.map(({ toIndex }) => toIndex))
  return {
    matches,
    matchedFrom: matched,
    matchedTo: matched,
    ambiguityByTo: new Map(),
  }
}

/**
 * Pairs the paragraphs of two versions of a story: by id, then by wording that
 * occurs once in each, then by similar wording between those already paired,
 * then by very similar wording anywhere.
 *
 * An id belongs to the paragraph mark, not the wording. When Word splits a
 * paragraph the second part keeps the id however short it is, when it joins
 * two the id of the second is left, and what is moved or pasted gets a new id.
 * So an id gives way where the wording has clearly gone somewhere else.
 */
export function alignParagraphs(
  from: readonly TrackedParagraph[],
  to: readonly TrackedParagraph[],
): Alignment {
  const fromIds = countBy(from, sourceIdOf)
  const toIds = countBy(to, sourceIdOf)
  const fromTexts = countBy(from, textOf)
  const toTexts = countBy(to, textOf)
  const once = (text: string) =>
    fromTexts.get(text) === 1 && toTexts.get(text) === 1
  /** An id that occurs twice in one version says nothing about either. */
  const repeatsId = ({ sourceId }: TrackedParagraph) =>
    sourceId !== undefined &&
    ((fromIds.get(sourceId) ?? 0) > 1 || (toIds.get(sourceId) ?? 0) > 1)
  const indexesOf = (
    paragraphs: readonly TrackedParagraph[],
    test: (paragraph: TrackedParagraph) => boolean,
  ) => new Set(paragraphs.flatMap((item, index) => (test(item) ? [index] : [])))
  const ambiguousFrom = indexesOf(from, repeatsId)
  const ambiguousTo = indexesOf(to, repeatsId)

  const matches: AlignedPair[] = []
  const matchedFrom = new Set<number>()
  const matchedTo = new Set<number>()
  const pair = (fromIndex: number, toIndex: number, alignment: AlignedBy) => {
    if (matchedFrom.has(fromIndex) || matchedTo.has(toIndex)) return
    matches.push({ fromIndex, toIndex, alignment })
    matchedFrom.add(fromIndex)
    matchedTo.add(toIndex)
  }

  const hasPartner = ({ sourceId }: TrackedParagraph) =>
    sourceId !== undefined && fromIds.has(sourceId) && toIds.has(sourceId)
  const wordingWentElsewhere = (fromIndex: number, toIndex: number) => {
    const earlier = from[fromIndex]!
    const later = to[toIndex]!
    if (earlier.text === later.text) return false
    const score = tokenSimilarity(earlier.text, later.text)
    if (score >= TRUSTED_ID_SIMILARITY) return false
    if (!isBlank(earlier.text) && once(earlier.text)) return true
    if (!isBlank(later.text) && once(later.text)) return true
    const closer = (
      text: string,
      paragraphs: readonly TrackedParagraph[],
      index: number,
    ) =>
      [paragraphs[index - 1], paragraphs[index + 1]].some((neighbour) => {
        if (!neighbour || hasPartner(neighbour)) return false
        const other = tokenSimilarity(text, neighbour.text)
        return other >= TRUSTED_ID_SIMILARITY && other - score >= CLEARLY_CLOSER
      })
    return (
      closer(earlier.text, to, toIndex) || closer(later.text, from, fromIndex)
    )
  }

  const toBySourceId = new Map<string, number>()
  to.forEach(({ sourceId }, index) => {
    if (sourceId !== undefined && !ambiguousTo.has(index)) {
      toBySourceId.set(sourceId, index)
    }
  })
  const doubted: [number, number][] = []
  from.forEach(({ sourceId }, fromIndex) => {
    if (sourceId === undefined || ambiguousFrom.has(fromIndex)) return
    const toIndex = toBySourceId.get(sourceId)
    if (toIndex === undefined) return
    if (wordingWentElsewhere(fromIndex, toIndex)) {
      doubted.push([fromIndex, toIndex])
    } else pair(fromIndex, toIndex, 'source_para_id')
  })

  const toByText = new Map<string, number>()
  to.forEach(({ text }, index) => {
    if (once(text) && !ambiguousTo.has(index)) toByText.set(text, index)
  })
  from.forEach(({ text }, fromIndex) => {
    const toIndex = toByText.get(text)
    if (toIndex === undefined || ambiguousFrom.has(fromIndex)) return
    pair(fromIndex, toIndex, 'text')
  })

  const similarity = alignSimilarityMatches({
    fromParagraphs: from,
    toParagraphs: to,
    matches,
    matchedFrom,
    matchedTo,
    excludedFrom: ambiguousFrom,
    excludedTo: ambiguousTo,
  })
  for (const match of similarity.matches) {
    pair(match.fromIndex, match.toIndex, 'similarity')
  }
  // The id is still the best there is if the wording led nowhere.
  for (const [fromIndex, toIndex] of doubted) {
    pair(fromIndex, toIndex, 'source_para_id')
  }

  const unmatched = (
    paragraphs: readonly TrackedParagraph[],
    ...taken: ReadonlySet<number>[]
  ) =>
    paragraphs.flatMap(({ text }, index) =>
      taken.some((indexes) => indexes.has(index)) ? [] : [{ index, text }],
    )
  for (const match of matchMovedParagraphs(
    unmatched(from, matchedFrom, ambiguousFrom),
    unmatched(to, matchedTo, ambiguousTo),
  )) {
    pair(match.fromIndex, match.toIndex, 'similarity')
  }

  // A blank line has no wording to go by, only what it comes after.
  const toByFrom = new Map(
    matches.map(({ fromIndex, toIndex }) => [fromIndex, toIndex]),
  )
  from.forEach(({ text }, fromIndex) => {
    if (!isBlank(text) || ambiguousFrom.has(fromIndex)) return
    if (matchedFrom.has(fromIndex)) return
    const before = fromIndex === 0 ? -1 : toByFrom.get(fromIndex - 1)
    if (before === undefined) return
    const toIndex = before + 1
    if (to[toIndex]?.text !== text || ambiguousTo.has(toIndex)) return
    if (matchedTo.has(toIndex)) return
    pair(fromIndex, toIndex, 'text')
    toByFrom.set(fromIndex, toIndex)
  })

  const ambiguityByTo = new Map<
    number,
    'ambiguous_identity' | 'unresolvable_identity'
  >()
  to.forEach(({ text, sourceId }, index) => {
    if (matchedTo.has(index)) return
    if (
      ambiguousTo.has(index) ||
      similarity.ambiguousTo.has(index) ||
      (toTexts.get(text) ?? 0) > 1 ||
      (fromTexts.get(text) ?? 0) > 1
    ) {
      ambiguityByTo.set(index, 'ambiguous_identity')
    } else if (sourceId === undefined && matchedFrom.size < from.length) {
      ambiguityByTo.set(index, 'unresolvable_identity')
    }
  })
  return { matches, matchedFrom, matchedTo, ambiguityByTo }
}

/**
 * The paired paragraphs that are out of order, by their later index. As few
 * are called moved as will explain the new order, and where that is even, those
 * that kept their id are taken to have stayed, as Word gives moved ones a new
 * id. Blank paragraphs only take up room, so they never count as moved.
 */
export function movedParagraphs(
  { matches }: Pick<Alignment, 'matches'>,
  to: readonly TrackedParagraph[],
): ReadonlySet<number> {
  const pairs = matches
    .filter(({ toIndex }) => !isBlank(to[toIndex]?.text ?? ''))
    .sort((left, right) => left.fromIndex - right.fromIndex)
  if (
    pairs.every(
      ({ toIndex }, at) => at === 0 || toIndex > pairs[at - 1]!.toIndex,
    )
  ) {
    return new Set()
  }
  // The heaviest run in order, with a tree of the best run up to each place.
  type Run = { weight: number; end: number }
  const best: Run[] = Array.from({ length: to.length + 1 }, () => ({
    weight: 0,
    end: -1,
  }))
  const previous: number[] = []
  let longest: Run = { weight: 0, end: -1 }
  pairs.forEach(({ toIndex, alignment }, at) => {
    let before: Run = { weight: 0, end: -1 }
    for (let node = toIndex; node > 0; node -= node & -node) {
      if (best[node]!.weight > before.weight) before = best[node]!
    }
    const kept = alignment === 'source_para_id' ? 1 : 0
    const run = { weight: before.weight + pairs.length + 1 + kept, end: at }
    previous[at] = before.end
    for (let node = toIndex + 1; node <= to.length; node += node & -node) {
      if (run.weight > best[node]!.weight) best[node] = run
    }
    if (run.weight > longest.weight) longest = run
  })
  const moved = new Set(pairs.map(({ toIndex }) => toIndex))
  for (let at = longest.end; at >= 0; at = previous[at]!) {
    moved.delete(pairs[at]!.toIndex)
  }
  return moved
}
