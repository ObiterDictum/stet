import { assertValidVersionChain } from './chain'
import { TrackerRefusalError } from './errors'
import type { DocumentHistory } from './history-file'
import { historyPositions } from './receipts'
import type { VersionSnapshot } from './storage'

/**
 * A copy of a history with only the versions named, to give to someone who
 * should not have the rest. It says how many were left out between them, and
 * nothing about what those held, and can still be checked against the whole
 * history by whoever has that.
 *
 * Milestones on other versions are left out, and so is what the document is a
 * draft of. The copy ends at the last version named: that later ones exist is
 * not mentioned, just as it would not be had it been made at the time.
 */
export async function chooseVersions(
  history: DocumentHistory,
  versionIds: Iterable<string>,
): Promise<DocumentHistory> {
  const chosen = new Set(versionIds)
  const byId = new Map(
    history.versions.map((version) => [version.meta.versionId, version]),
  )
  for (const versionId of chosen) {
    if (byId.has(versionId)) continue
    throw new TrackerRefusalError(
      'version_not_found',
      `Version ${versionId} was not found in the document history.`,
      { versionId },
    )
  }
  if (chosen.size === 0) {
    throw new TrackerRefusalError(
      'version_not_found',
      'No versions were chosen.',
    )
  }

  const positions = await historyPositions(
    assertValidVersionChain(history.versions.map(({ meta }) => meta)),
  )
  const versions: VersionSnapshot[] = []
  let kept: (typeof positions)[number] | undefined
  positions.forEach((entry, index) => {
    const { leftOutBefore, ...meta } = entry.meta
    if (!chosen.has(meta.versionId)) return
    const count = entry.position - (kept?.position ?? 0) - 1
    const digestAfter =
      leftOutBefore?.digestAfter ?? positions[index - 1]?.digest
    versions.push({
      meta:
        count === 0 || digestAfter === undefined
          ? meta
          : {
              ...meta,
              leftOutBefore: {
                count,
                afterVersionId: kept?.meta.versionId ?? null,
                digestBefore: kept?.digest ?? null,
                digestAfter,
              },
            },
      bytes: byId.get(meta.versionId)!.bytes,
    })
    kept = entry
  })
  return {
    ...history,
    versions,
    milestones: history.milestones.filter(({ versionId }) =>
      chosen.has(versionId),
    ),
    draftOf: null,
  }
}
