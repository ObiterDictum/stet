import { canonicalJson } from './canonical-json'
import { assertValidVersionChain } from './chain'
import type { DocumentHistory } from './history-file'
import { historyDigestEntry } from './receipts'
import type { Milestone } from './schema'

export type HistoryCopyComparison = {
  /**
   * How the second copy stands to the first: `ahead` has versions the first
   * lacks, `behind` lacks versions the first has, and `diverged` is both.
   * `unrelated` copies share no version.
   */
  readonly relation: 'same' | 'ahead' | 'behind' | 'diverged' | 'unrelated'
  /** The last version they share. */
  readonly commonVersionId: string | null
  /** Milestones only the second copy has, on whichever version. */
  readonly newMilestones: readonly Milestone[]
}

type Copy = Pick<DocumentHistory, 'documentId' | 'milestones'> & {
  readonly versions: readonly Pick<
    DocumentHistory['versions'][number],
    'meta'
  >[]
}

function entries(copy: Copy): readonly string[] {
  return assertValidVersionChain(copy.versions.map(({ meta }) => meta)).map(
    (meta) => canonicalJson(historyDigestEntry(meta)),
  )
}

/**
 * Compares two copies of one document's history, such as yours and the one
 * somebody sent back. Versions count as shared only if everything recorded
 * about them agrees, not just their ids. Copies that diverged can be brought
 * together with `combineDraft`, from the last version they share.
 */
export function compareHistoryCopies(
  first: Copy,
  second: Copy,
): HistoryCopyComparison {
  const before = entries(first)
  const after = entries(second)
  let shared = 0
  if (first.documentId === second.documentId) {
    while (shared < before.length && before[shared] === after[shared]) {
      shared += 1
    }
  }
  if (shared === 0) {
    return { relation: 'unrelated', commonVersionId: null, newMilestones: [] }
  }
  const ahead = after.length > shared
  const behind = before.length > shared
  const known = new Set(first.milestones.map(canonicalJson))
  return {
    relation:
      ahead && behind
        ? 'diverged'
        : ahead
          ? 'ahead'
          : behind
            ? 'behind'
            : 'same',
    commonVersionId:
      assertValidVersionChain(first.versions.map(({ meta }) => meta))[
        shared - 1
      ]?.versionId ?? null,
    newMilestones: second.milestones.filter(
      (milestone) => !known.has(canonicalJson(milestone)),
    ),
  }
}
