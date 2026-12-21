import type { DocumentVersionMeta, DocumentVersionSnapshot } from '@scribo/core'

import { TrackerRefusalError } from './errors'
import type { TrackerRefusal, TrackerRefusalCode } from './schema'

export type { DocumentVersionMeta, DocumentVersionSnapshot }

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

export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const buffer = new ArrayBuffer(bytes.byteLength)
  new Uint8Array(buffer).set(bytes)
  const digest = await globalThis.crypto.subtle.digest('SHA-256', buffer)
  return [...new Uint8Array(digest)]
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('')
}

export async function verifySnapshotIntegrity(
  snapshot: DocumentVersionSnapshot,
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

export type VersionChainReport = {
  readonly isValid: boolean
  readonly rootVersionId: string | null
  readonly latestVersionId: string | null
  readonly ordered: readonly DocumentVersionMeta[]
  readonly issues: readonly TrackerRefusal[]
}

export function verifyVersionChain(
  versions: readonly DocumentVersionMeta[],
): VersionChainReport {
  const issues: TrackerRefusal[] = []
  const byId = new Map<string, DocumentVersionMeta>()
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

  const roots: DocumentVersionMeta[] = []
  const children = new Map<string, DocumentVersionMeta[]>()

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

    if (version.parentVersionId === null) {
      roots.push(version)
      continue
    }
    if (!byId.has(version.parentVersionId)) {
      issues.push(
        issue(
          'invalid_lineage',
          `Version ${version.versionId} names missing parent version ${version.parentVersionId}.`,
          version.versionId,
        ),
      )
      continue
    }
    const siblings = children.get(version.parentVersionId)
    if (siblings) siblings.push(version)
    else children.set(version.parentVersionId, [version])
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
    const path: DocumentVersionMeta[] = []
    const indexById = new Map<string, number>()
    let current: DocumentVersionMeta | undefined = start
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
      const parentId: string | null = current.parentVersionId
      current = parentId === null ? undefined : byId.get(parentId)
    }
    for (const version of path) done.add(version.versionId)
  }

  const ordered: DocumentVersionMeta[] = []
  const visited = new Set<string>()
  const stack: DocumentVersionMeta[] = []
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
  versions: readonly DocumentVersionMeta[],
): readonly DocumentVersionMeta[] {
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
  versions: readonly DocumentVersionMeta[],
  versionId: string,
): readonly DocumentVersionMeta[] {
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
