import { TrackerRefusalError } from './errors'
import { sha256Hex } from './hash'
import type { TrackerRefusal, TrackerRefusalCode } from './schema'
import type { VersionMeta, VersionSnapshot } from './storage'

export { sha256Hex } from './hash'

export type {
  VersionMeta as DocumentVersionMeta,
  VersionSnapshot as DocumentVersionSnapshot,
} from './storage'

function issue(
  code: TrackerRefusalCode,
  message: string,
  versionId?: string,
): TrackerRefusal {
  return {
    code,
    message,
    ...(versionId === undefined ? {} : { versionId }),
  }
}

export async function verifySnapshotIntegrity(
  snapshot: VersionSnapshot,
): Promise<void> {
  const actual = await sha256Hex(snapshot.bytes)
  if (actual !== snapshot.meta.contentHash) {
    throw new TrackerRefusalError(
      'integrity_mismatch',
      `Version ${snapshot.meta.versionId} bytes do not match its recorded content hash.`,
      { versionId: snapshot.meta.versionId },
    )
  }
}

/** The version before this one, of those that this copy includes. */
function previousVersionId(version: VersionMeta): string | null {
  return version.leftOutBefore
    ? version.leftOutBefore.afterVersionId
    : version.parentVersionId
}

export type VersionChainReport = {
  readonly isValid: boolean
  readonly rootVersionId: string | null
  readonly latestVersionId: string | null
  readonly ordered: readonly VersionMeta[]
  readonly issues: readonly TrackerRefusal[]
}

export function verifyVersionChain(
  versions: readonly VersionMeta[],
): VersionChainReport {
  const issues: TrackerRefusal[] = []
  const byId = new Map<string, VersionMeta>()
  const duplicateIds = new Set<string>()

  for (const version of versions) {
    if (byId.has(version.versionId)) {
      if (!duplicateIds.has(version.versionId)) {
        duplicateIds.add(version.versionId)
        issues.push(
          issue(
            'version_id_conflict',
            `Version id ${version.versionId} appears more than once in the history.`,
            version.versionId,
          ),
        )
      }
      continue
    }
    byId.set(version.versionId, version)
  }

  const unique = [...byId.values()]
  if (unique.length === 0) {
    return {
      isValid: true,
      rootVersionId: null,
      latestVersionId: null,
      ordered: [],
      issues: [],
    }
  }

  const roots: VersionMeta[] = []
  const children = new Map<string, VersionMeta[]>()

  for (const version of unique) {
    if (version.lineage) {
      if (version.lineage.baseVersionId !== version.parentVersionId) {
        issues.push(
          issue(
            'invalid_lineage',
            `Version ${version.versionId} has lineage base ${version.lineage.baseVersionId} that does not match its parent ${String(version.parentVersionId)}.`,
            version.versionId,
          ),
        )
      }
      if (version.lineage.versionId !== version.versionId) {
        issues.push(
          issue(
            'invalid_lineage',
            `Version ${version.versionId} has lineage naming version ${version.lineage.versionId}.`,
            version.versionId,
          ),
        )
      }
    }

    if (
      version.leftOutBefore &&
      (version.parentVersionId === null || byId.has(version.parentVersionId))
    ) {
      issues.push(
        issue(
          'invalid_lineage',
          `Version ${version.versionId} is said to follow versions that were left out, but its parent is ${version.parentVersionId ?? 'nothing'}.`,
          version.versionId,
        ),
      )
    }

    const previousId = previousVersionId(version)
    if (previousId === null) {
      roots.push(version)
      continue
    }
    if (!byId.has(previousId)) {
      issues.push(
        issue(
          'invalid_lineage',
          `Version ${version.versionId} names missing parent version ${previousId}.`,
          version.versionId,
        ),
      )
      continue
    }
    const siblings = children.get(previousId)
    if (siblings) siblings.push(version)
    else children.set(previousId, [version])
  }

  if (roots.length === 0) {
    issues.push(
      issue(
        'invalid_lineage',
        'The version history has no root version.',
        unique[0]?.versionId,
      ),
    )
  } else if (roots.length > 1) {
    issues.push(
      issue(
        'invalid_lineage',
        `The version history has ${roots.length} root versions; exactly one is required.`,
        roots[1]?.versionId,
      ),
    )
  }

  for (const [parentId, siblings] of children) {
    if (siblings.length <= 1) continue
    const extra = siblings[1]
    issues.push(
      issue(
        'invalid_lineage',
        `Version ${parentId} has ${siblings.length} child versions; the history must be strictly linear.`,
        extra?.versionId,
      ),
    )
  }

  let hasCycle = false
  const done = new Set<string>()
  const reportedCycles = new Set<string>()
  for (const start of unique) {
    if (done.has(start.versionId)) continue
    const path: VersionMeta[] = []
    const indexById = new Map<string, number>()
    let current: VersionMeta | undefined = start
    while (current !== undefined && !done.has(current.versionId)) {
      const existing = indexById.get(current.versionId)
      if (existing !== undefined) {
        const cycle = path.slice(existing)
        const signature = cycle
          .map((version) => version.versionId)
          .sort()
          .join('\u0000')
        if (!reportedCycles.has(signature)) {
          reportedCycles.add(signature)
          hasCycle = true
          issues.push(
            issue(
              'invalid_lineage',
              `The version history contains a cycle involving ${cycle.map((version) => version.versionId).join(', ')}.`,
              cycle[0]?.versionId,
            ),
          )
        }
        break
      }
      indexById.set(current.versionId, path.length)
      path.push(current)
      const parentId: string | null = previousVersionId(current)
      current = parentId === null ? undefined : byId.get(parentId)
    }
    for (const version of path) done.add(version.versionId)
  }

  const ordered: VersionMeta[] = []
  const visited = new Set<string>()
  const stack: VersionMeta[] = []
  for (let index = roots.length - 1; index >= 0; index -= 1) {
    const root = roots[index]
    if (root) stack.push(root)
  }
  const visitFromStack = () => {
    while (stack.length > 0) {
      const version = stack.pop()
      if (!version || visited.has(version.versionId)) continue
      visited.add(version.versionId)
      ordered.push(version)
      const kids = children.get(version.versionId) ?? []
      for (let index = kids.length - 1; index >= 0; index -= 1) {
        const kid = kids[index]
        if (kid) stack.push(kid)
      }
    }
  }
  visitFromStack()
  for (const version of unique) {
    if (visited.has(version.versionId)) continue
    stack.push(version)
    visitFromStack()
  }

  const orderedIndexById = new Map(
    ordered.map((version, index) => [version.versionId, index]),
  )
  for (const version of ordered) {
    const restoredFromVersionId = version.restoredFromVersionId
    if (restoredFromVersionId === undefined) continue
    if (!byId.has(restoredFromVersionId)) {
      const before = ordered.slice(
        0,
        orderedIndexById.get(version.versionId)! + 1,
      )
      if (before.some(({ leftOutBefore }) => leftOutBefore)) continue
      issues.push(
        issue(
          'invalid_lineage',
          `Version ${version.versionId} names missing restore origin ${restoredFromVersionId}.`,
          version.versionId,
        ),
      )
      continue
    }
    const restoredIndex = orderedIndexById.get(restoredFromVersionId)
    const versionIndex = orderedIndexById.get(version.versionId)
    if (
      restoredFromVersionId === version.versionId ||
      restoredIndex === undefined ||
      versionIndex === undefined ||
      restoredIndex >= versionIndex
    ) {
      issues.push(
        issue(
          'invalid_lineage',
          `Version ${version.versionId} names restore origin ${restoredFromVersionId} that is not an earlier version in the chain.`,
          version.versionId,
        ),
      )
    }
  }

  const leaves = unique.filter(
    (version) => (children.get(version.versionId)?.length ?? 0) === 0,
  )
  const rootVersionId =
    roots.length === 1 && roots[0] ? roots[0].versionId : null
  const latestVersionId =
    !hasCycle && rootVersionId !== null && leaves.length === 1
      ? (leaves[0]?.versionId ?? null)
      : null

  return {
    isValid: issues.length === 0,
    rootVersionId,
    latestVersionId,
    ordered,
    issues,
  }
}

export function assertValidVersionChain(
  versions: readonly VersionMeta[],
): readonly VersionMeta[] {
  const report = verifyVersionChain(versions)
  if (!report.isValid) {
    const first = report.issues[0]
    if (first) throw new TrackerRefusalError(first)
    throw new TrackerRefusalError(
      'invalid_lineage',
      'The document version history is invalid.',
    )
  }
  return report.ordered
}

export function getVersionAncestry(
  versions: readonly VersionMeta[],
  versionId: string,
): readonly VersionMeta[] {
  const ordered = assertValidVersionChain(versions)
  const index = ordered.findIndex((version) => version.versionId === versionId)
  if (index === -1) {
    throw new TrackerRefusalError(
      'version_not_found',
      `Version ${versionId} was not found in the document history.`,
      { versionId },
    )
  }
  return ordered.slice(0, index + 1)
}

/** The snapshots from first to last, once the chain and their bytes check out. */
export async function orderVerifiedSnapshots(
  snapshots: readonly VersionSnapshot[],
): Promise<readonly VersionSnapshot[]> {
  const report = verifyVersionChain(snapshots.map((snapshot) => snapshot.meta))
  if (!report.isValid) {
    const first = report.issues[0]
    if (first) throw new TrackerRefusalError(first)
    throw new TrackerRefusalError(
      'invalid_lineage',
      'The document version history is invalid.',
    )
  }
  const byId = new Map(
    snapshots.map((snapshot) => [snapshot.meta.versionId, snapshot]),
  )
  const ordered = report.ordered.map(({ versionId }) => {
    const snapshot = byId.get(versionId)
    if (snapshot) return snapshot
    throw new TrackerRefusalError(
      'version_not_found',
      `Version ${versionId} was not found in the supplied snapshots.`,
      { versionId },
    )
  })
  for (const snapshot of ordered) await verifySnapshotIntegrity(snapshot)
  return ordered
}
