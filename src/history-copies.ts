import { canonicalJson } from './canonical-json'
import { assertValidVersionChain } from './chain'
import { withoutConfirmation } from './confirmations'
import type { DocumentHistory } from './history-file'
import { historyPositions } from './receipts'
import type { Milestone } from './schema'

export type HistoryCopyComparison = {
  /**
   * How the second copy stands to the first: `ahead` has versions the first
   * lacks, `behind` lacks versions the first has, and `diverged` means that the
   * two disagree about some version. `unrelated` copies share no version.
   * `unclear` is where too much was left out of one to tell.
   */
  readonly relation:
    'same' | 'ahead' | 'behind' | 'diverged' | 'unrelated' | 'unclear'
  /** The last version up to which they agree and that both include. */
  readonly commonVersionId: string | null
  /** Milestones only the second copy has, on whichever version. */
  readonly newMilestones: readonly Milestone[]
}

const identify = (milestone: Milestone) =>
  canonicalJson(withoutConfirmation(milestone))

type Copy = Pick<DocumentHistory, 'documentId' | 'milestones'> & {
  readonly versions: readonly Pick<
    DocumentHistory['versions'][number],
    'meta'
  >[]
}

type Point = {
  readonly digest: string
  /** Nothing for the last of the versions left out. */
  readonly versionId: string | null
}

/** What a copy knows of the whole history, by place in it, in order. */
async function pointsOf(copy: Copy): Promise<ReadonlyMap<number, Point>> {
  const points = new Map<number, Point>()
  for (const { meta, position, digest } of await historyPositions(
    assertValidVersionChain(copy.versions.map((version) => version.meta)),
  )) {
    if (meta.leftOutBefore) {
      points.set(position - 1, {
        digest: meta.leftOutBefore.digestAfter,
        versionId: null,
      })
    }
    points.set(position, { digest, versionId: meta.versionId })
  }
  return points
}

/**
 * Compares two copies of one document's history, such as yours and the one
 * somebody sent back. Versions count as shared only if everything recorded
 * about them and all before them agrees, not just their ids. Copies that
 * diverged can be brought together with `combineDraft`, from the last version
 * they share.
 */
export async function compareHistoryCopies(
  first: Copy,
  second: Copy,
): Promise<HistoryCopyComparison> {
  const unrelated: HistoryCopyComparison = {
    relation: 'unrelated',
    commonVersionId: null,
    newMilestones: [],
  }
  if (first.documentId !== second.documentId) return unrelated
  const before = await pointsOf(first)
  const after = await pointsOf(second)

  let shared = 0
  let commonVersionId: string | null = null
  let disagree = false
  for (const [position, point] of before) {
    const other = after.get(position)
    if (!other) continue
    if (other.digest !== point.digest) {
      disagree = true
      break
    }
    shared = position
    if (point.versionId !== null && other.versionId !== null) {
      commonVersionId = point.versionId
    }
  }
  if (disagree && shared === 0) return unrelated

  const ahead = Math.max(...after.keys()) > shared
  const behind = Math.max(...before.keys()) > shared
  const known = new Set(first.milestones.map(identify))
  return {
    relation: disagree
      ? 'diverged'
      : ahead && behind
        ? 'unclear'
        : ahead
          ? 'ahead'
          : behind
            ? 'behind'
            : 'same',
    commonVersionId,
    newMilestones: second.milestones.filter(
      (milestone) => !known.has(identify(milestone)),
    ),
  }
}
