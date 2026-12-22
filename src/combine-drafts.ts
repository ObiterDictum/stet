import { alignParagraphs, movedParagraphs } from './alignment'
import { diffTokens, type TextDeltaSegment } from './compare'
import { identicalInOrder, type ReturnedDraftBase } from './returned-draft'
import type {
  CombineAlignment,
  CombineChoice,
  CombineItem,
  TrackedParagraph,
} from './model'

/**
 * Pairs the paragraphs of two drafts. Those with the same words are paired in
 * order first, so that blank lines and "[Reserved]" are not taken for changes.
 */
export function alignDrafts(
  from: readonly Pick<TrackedParagraph, 'text' | 'sourceId'>[],
  to: readonly Pick<TrackedParagraph, 'text' | 'sourceId'>[],
): CombineAlignment {
  const same = identicalInOrder(from, to)
  const fromIds = new Map(same.map(([left]) => [left, `same:${String(left)}`]))
  const toIds = new Map(
    same.map(([left, right]) => [right, `same:${String(left)}`]),
  )
  const tracked = (
    paragraphs: readonly Pick<TrackedParagraph, 'text' | 'sourceId'>[],
    ids: ReadonlyMap<number, string>,
  ) =>
    paragraphs.map(({ text, sourceId }, index): TrackedParagraph => {
      const id =
        ids.get(index) ??
        (sourceId === undefined ? undefined : `source:${sourceId}`)
      return {
        text,
        formatSignature: '',
        ...(id === undefined ? {} : { sourceId: id }),
      }
    })
  const later = tracked(to, toIds)
  const alignment = alignParagraphs(tracked(from, fromIds), later)
  return {
    pairs: alignment.matches.map(({ fromIndex, toIndex }) => [
      fromIndex,
      toIndex,
    ]),
    moved: movedParagraphs(alignment, later),
  }
}

export type CombineDraftInput = {
  readonly documentId: string
  readonly bytes: Uint8Array
  /** The version the draft was made from. Worked out if omitted. */
  readonly baseVersionId?: string
  /**
   * The version the choices were made against. Refused if there is a newer
   * one, as the choices may then be about something else.
   */
  readonly currentVersionId?: string
  /** What was decided, by the id of an item from an earlier call. */
  readonly choices?: Readonly<Record<string, CombineChoice>>
}

/** Each compared with the version both sides started from. */
export type CombinedDraftItem = CombineItem & {
  readonly currentDeltas: readonly TextDeltaSegment[]
  readonly draftDeltas: readonly TextDeltaSegment[]
  /** Nothing where both changes cannot be had. */
  readonly combinedDeltas: readonly TextDeltaSegment[] | null
}

export function withDeltas(item: CombineItem): CombinedDraftItem {
  const since = (text: string | null) =>
    diffTokens(item.baseText ?? '', text ?? '')
  return {
    ...item,
    currentDeltas: since(item.currentText),
    draftDeltas: since(item.draftText),
    combinedDeltas:
      item.combinedText === null ? null : since(item.combinedText),
  }
}

export type CombinedDraft = {
  readonly documentId: string
  readonly base: ReturnedDraftBase
  /** The version the draft was combined with, to save the result on top of. */
  readonly currentVersionId: string
  readonly items: readonly CombinedDraftItem[]
  /** How many items still need a choice. */
  readonly undecided: number
  /** The combined document, or nothing while something is undecided. */
  readonly bytes: Uint8Array | null
  readonly commentsAdded: number
  /** Section breaks in the draft's new text. They are not brought over. */
  readonly sectionsLeftOut: number
}
