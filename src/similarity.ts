export const TOKEN_SIMILARITY_THRESHOLD = 0.5
export const SINGLE_GAP_SIMILARITY_THRESHOLD = 0.3

export type SimilarityParagraph = {
  readonly index: number
  readonly text: string
  readonly style?: string
}

export type SimilarityMatch = {
  readonly fromIndex: number
  readonly toIndex: number
}

export type SimilarityAlignment = {
  readonly matches: readonly SimilarityMatch[]
  readonly ambiguousTo: ReadonlySet<number>
}

type GapMatch = SimilarityMatch & {
  readonly score: number
}

function normalizeText(text: string): string {
  return text.normalize('NFKC').toLowerCase()
}

export function tokenizeSimilarityText(text: string): readonly string[] {
  return normalizeText(text).match(/[\p{L}\p{N}_]+/gu) ?? []
}

type TokenCounts = {
  readonly total: number
  readonly counts: ReadonlyMap<string, number>
}

function tokenCounts(text: string): TokenCounts {
  const counts = new Map<string, number>()
  const tokens = tokenizeSimilarityText(text)
  for (const token of tokens) counts.set(token, (counts.get(token) ?? 0) + 1)
  return { total: tokens.length, counts }
}

function countSimilarity(left: TokenCounts, right: TokenCounts): number {
  if (left.total === 0 || right.total === 0) return 0
  let overlap = 0
  for (const [token, count] of left.counts) {
    overlap += Math.min(count, right.counts.get(token) ?? 0)
  }
  return (2 * overlap) / (left.total + right.total)
}

/**
 * Multiset Dice coefficient over normalized word tokens. Returns 0 for empty
 * token sets and 1 for identical token multisets.
 */
export function tokenSimilarity(leftText: string, rightText: string): number {
  return countSimilarity(tokenCounts(leftText), tokenCounts(rightText))
}

/** Out of its place, wording has to be this close to be the same paragraph. */
const MOVED_SIMILARITY = 0.7
/** And this much closer than any other paragraph that is left. */
const MOVED_MARGIN = 0.1
/** Shorter ones, such as headings, are too easily alike. */
const MOVED_MIN_TOKENS = 6
const MAX_MOVED_PAIRS = 1_000_000

/** Pairs paragraphs that were moved and reworded, wherever they are now. */
export function matchMovedParagraphs(
  from: readonly SimilarityParagraph[],
  to: readonly SimilarityParagraph[],
): readonly SimilarityMatch[] {
  const countable = (items: readonly SimilarityParagraph[]) =>
    items
      .map(({ index, text }) => ({ index, tokens: tokenCounts(text) }))
      .filter(({ tokens }) => tokens.total >= MOVED_MIN_TOKENS)
  const earlier = countable(from)
  const later = countable(to)
  if (earlier.length * later.length > MAX_MOVED_PAIRS) return []
  type Best = { score: number; next: number; index: number }
  const none = (): Best => ({ score: 0, next: 0, index: -1 })
  const bestFrom = earlier.map(none)
  const bestTo = later.map(none)
  const offer = (best: Best, score: number, index: number) => {
    if (score > best.score) {
      best.next = best.score
      best.score = score
      best.index = index
    } else if (score > best.next) best.next = score
  }
  earlier.forEach((left, leftAt) => {
    later.forEach((right, rightAt) => {
      const score = countSimilarity(left.tokens, right.tokens)
      offer(bestFrom[leftAt]!, score, rightAt)
      offer(bestTo[rightAt]!, score, leftAt)
    })
  })
  const clear = ({ score, next }: Best) =>
    score >= MOVED_SIMILARITY && score - next >= MOVED_MARGIN
  return bestFrom.flatMap((best, leftAt) => {
    const back = bestTo[best.index]
    if (!back || back.index !== leftAt || !clear(best) || !clear(back))
      return []
    return [
      { fromIndex: earlier[leftAt]!.index, toIndex: later[best.index]!.index },
    ]
  })
}

function samePositionAndStyle(
  fromItem: SimilarityParagraph,
  toItem: SimilarityParagraph,
): boolean {
  return (
    fromItem.index === toItem.index &&
    fromItem.text.trim().length > 0 &&
    toItem.text.trim().length > 0 &&
    fromItem.style === toItem.style
  )
}

function scoresAreEqual(left: number, right: number): boolean {
  return Math.abs(left - right) <= 1e-9
}

function matchSimilarityGap(
  fromItems: readonly SimilarityParagraph[],
  toItems: readonly SimilarityParagraph[],
): { matches: readonly GapMatch[]; ambiguousTo: ReadonlySet<number> } {
  const matches: GapMatch[] = []
  const ambiguousTo = new Set<number>()
  if (fromItems.length === 0 || toItems.length === 0) {
    return { matches, ambiguousTo }
  }
  const singleGap = fromItems.length === 1 && toItems.length === 1
  const scores: number[][] = fromItems.map((fromItem) =>
    toItems.map((toItem) => {
      const score = tokenSimilarity(fromItem.text, toItem.text)
      const eligible = singleGap
        ? score >= SINGLE_GAP_SIMILARITY_THRESHOLD ||
          (score > 0 && samePositionAndStyle(fromItem, toItem))
        : score >= TOKEN_SIMILARITY_THRESHOLD
      return eligible ? score : -1
    }),
  )

  const fromTopCandidates = fromItems.map((_, fromPosition) => {
    const row = scores[fromPosition]
    let max = -1
    for (const score of row) max = Math.max(max, score)
    if (max < 0) return []
    const candidates: number[] = []
    for (let toPosition = 0; toPosition < toItems.length; toPosition += 1) {
      if (scoresAreEqual(row[toPosition] ?? -1, max)) {
        candidates.push(toPosition)
      }
    }
    return candidates
  })
  const toTopCandidates = toItems.map((_, toPosition) => {
    let max = -1
    for (
      let fromPosition = 0;
      fromPosition < fromItems.length;
      fromPosition += 1
    ) {
      max = Math.max(max, scores[fromPosition]?.[toPosition] ?? -1)
    }
    if (max < 0) return []
    const candidates: number[] = []
    for (
      let fromPosition = 0;
      fromPosition < fromItems.length;
      fromPosition += 1
    ) {
      if (scoresAreEqual(scores[fromPosition]?.[toPosition] ?? -1, max)) {
        candidates.push(fromPosition)
      }
    }
    return candidates
  })

  for (const candidates of fromTopCandidates) {
    if (candidates.length > 1) {
      for (const toPosition of candidates) {
        ambiguousTo.add(toItems[toPosition].index)
      }
    }
  }
  for (let toPosition = 0; toPosition < toItems.length; toPosition += 1) {
    if ((toTopCandidates[toPosition]?.length ?? 0) > 1) {
      ambiguousTo.add(toItems[toPosition].index)
    }
  }

  const reliable: GapMatch[] = []
  for (
    let fromPosition = 0;
    fromPosition < fromItems.length;
    fromPosition += 1
  ) {
    const candidates = fromTopCandidates[fromPosition]
    if (!candidates || candidates.length !== 1) continue
    const toPosition = candidates[0]
    if (toPosition === undefined) continue
    const reverse = toTopCandidates[toPosition]
    if (!reverse || reverse.length !== 1 || reverse[0] !== fromPosition)
      continue
    const score = scores[fromPosition]?.[toPosition] ?? -1
    if (score < 0) continue
    reliable.push({
      fromIndex: fromItems[fromPosition].index,
      toIndex: toItems[toPosition].index,
      score,
    })
  }

  if (reliable.length === 0) return { matches, ambiguousTo }

  const bestWeights = reliable.map((match) => match.score)
  const previous = Array.from({ length: reliable.length }, () => -1)
  let bestEnd = 0
  for (let index = 0; index < reliable.length; index += 1) {
    const current = reliable[index]
    for (let previousIndex = 0; previousIndex < index; previousIndex += 1) {
      const candidate = reliable[previousIndex]
      if (candidate.toIndex >= current.toIndex) continue
      const weight = (bestWeights[previousIndex] ?? 0) + current.score
      if (weight > (bestWeights[index] ?? 0)) {
        bestWeights[index] = weight
        previous[index] = previousIndex
      }
    }
    if ((bestWeights[index] ?? 0) > (bestWeights[bestEnd] ?? 0)) {
      bestEnd = index
    }
  }
  const selected: GapMatch[] = []
  let cursor = bestEnd
  while (cursor >= 0) {
    const match = reliable[cursor]
    if (!match) break
    selected.push(match)
    cursor = previous[cursor] ?? -1
  }
  selected.reverse()
  matches.push(...selected)
  return { matches, ambiguousTo }
}

function increasingAnchors(
  matches: readonly SimilarityMatch[],
): readonly SimilarityMatch[] {
  if (matches.length <= 1) return matches
  const sorted = [...matches].sort(
    (left, right) =>
      left.fromIndex - right.fromIndex || left.toIndex - right.toIndex,
  )
  const tails: number[] = []
  const previous = Array.from({ length: sorted.length }, () => -1)
  for (let index = 0; index < sorted.length; index += 1) {
    const current = sorted[index]
    if (!current) continue
    let low = 0
    let high = tails.length
    while (low < high) {
      const middle = (low + high) >> 1
      const tail = sorted[tails[middle] ?? 0]
      if ((tail?.toIndex ?? 0) < current.toIndex) low = middle + 1
      else high = middle
    }
    if (low > 0) previous[index] = tails[low - 1] ?? -1
    tails[low] = index
  }
  const anchors: SimilarityMatch[] = []
  let cursor = tails.at(-1) ?? -1
  while (cursor >= 0) {
    const match = sorted[cursor]
    if (!match) break
    anchors.push({
      fromIndex: match.fromIndex,
      toIndex: match.toIndex,
    })
    cursor = previous[cursor] ?? -1
  }
  return anchors.reverse()
}

function crossesExistingMatch(
  candidate: SimilarityMatch,
  matches: readonly SimilarityMatch[],
): boolean {
  return matches.some(
    (existing) =>
      (existing.fromIndex < candidate.fromIndex &&
        existing.toIndex > candidate.toIndex) ||
      (existing.fromIndex > candidate.fromIndex &&
        existing.toIndex < candidate.toIndex),
  )
}

export function alignSimilarityMatches(input: {
  readonly fromParagraphs: readonly {
    readonly text: string
    readonly style?: string
  }[]
  readonly toParagraphs: readonly {
    readonly text: string
    readonly style?: string
  }[]
  readonly matches: readonly SimilarityMatch[]
  readonly matchedFrom: ReadonlySet<number>
  readonly matchedTo: ReadonlySet<number>
  readonly excludedFrom?: ReadonlySet<number>
  readonly excludedTo?: ReadonlySet<number>
}): SimilarityAlignment {
  const anchors = increasingAnchors(input.matches)
  const matches: SimilarityMatch[] = []
  const ambiguousTo = new Set<number>()
  const processGap = (
    fromStart: number,
    fromEnd: number,
    toStart: number,
    toEnd: number,
  ) => {
    const fromItems: SimilarityParagraph[] = []
    for (let index = fromStart; index < fromEnd; index += 1) {
      if (input.matchedFrom.has(index)) continue
      if (input.excludedFrom?.has(index)) continue
      const paragraph = input.fromParagraphs[index]
      if (!paragraph) continue
      fromItems.push({
        index,
        text: paragraph.text,
        ...(paragraph.style === undefined ? {} : { style: paragraph.style }),
      })
    }
    const toItems: SimilarityParagraph[] = []
    for (let index = toStart; index < toEnd; index += 1) {
      if (input.matchedTo.has(index)) continue
      if (input.excludedTo?.has(index)) continue
      const paragraph = input.toParagraphs[index]
      if (!paragraph) continue
      toItems.push({
        index,
        text: paragraph.text,
        ...(paragraph.style === undefined ? {} : { style: paragraph.style }),
      })
    }
    if (fromItems.length === 0 || toItems.length === 0) return
    const gap = matchSimilarityGap(fromItems, toItems)
    for (const match of gap.matches) {
      if (crossesExistingMatch(match, input.matches)) continue
      matches.push({ fromIndex: match.fromIndex, toIndex: match.toIndex })
    }
    for (const index of gap.ambiguousTo) ambiguousTo.add(index)
  }

  let fromCursor = 0
  let toCursor = 0
  for (const anchor of anchors) {
    processGap(fromCursor, anchor.fromIndex, toCursor, anchor.toIndex)
    fromCursor = anchor.fromIndex + 1
    toCursor = anchor.toIndex + 1
  }
  processGap(
    fromCursor,
    input.fromParagraphs.length,
    toCursor,
    input.toParagraphs.length,
  )
  return { matches, ambiguousTo }
}
