import { canonicalJson } from './canonical-json'
import { verifyVersionChain } from './chain'
import { sha256Hex } from './hash'
import {
  historyReceiptSchema,
  type HistoryReceipt,
  type TrackerRefusal,
  type VersionLineage,
} from './schema'
import type { VersionMeta } from './storage'

/**
 * Domain separator naming the history digest format version for the running
 * digest algorithm.
 *
 * For an ordered, verified chain `entry_0 .. entry_n` (root to version):
 *
 *   digest_0 = sha256Hex(utf8("document-history-v1\n" + canonicalJson(entry_0)))
 *   digest_i = sha256Hex(utf8(digest_{i-1} + "\n" + canonicalJson(entry_i)))
 *
 * `entry` is `{ versionId, parentVersionId, contentHash, authorId,
 * authorName, createdAt, reason, restoredFromVersionId?, lineage? }` with
 * absent optional fields omitted. Where a copy leaves versions out, the digest at
 * the last of them stands in for `digest_{i-1}`. `canonicalJson` sorts object keys
 * recursively and emits no whitespace.
 */
export const HISTORY_DIGEST_DOMAIN = 'document-history-v1'

export type HistoryDigestEntry = {
  readonly versionId: string
  readonly parentVersionId: string | null
  readonly contentHash: string
  readonly authorId: string
  readonly authorName: string
  readonly createdAt: string
  readonly reason: string | null
  readonly restoredFromVersionId?: string
  readonly lineage?: VersionLineage
}

export type HistoryDigest = {
  readonly versionId: string
  readonly versionCount: number
  readonly contentHash: string
  readonly historyDigest: string
}

export type HistoryReceiptShapeResult =
  | { readonly valid: true; readonly receipt: HistoryReceipt }
  | { readonly valid: false; readonly refusal: TrackerRefusal }

export type HistoryReceiptCheckResult =
  | { readonly valid: true; readonly meta: VersionMeta }
  | { readonly valid: false; readonly refusal: TrackerRefusal }

const MAX_REFUSAL_MESSAGE_LENGTH = 10_000

const encoder = new TextEncoder()

function stringField(value: unknown, field: string): string | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const raw = (value as Record<string, unknown>)[field]
  return typeof raw === 'string' ? raw : undefined
}

function clipMessage(message: string): string {
  return message.length > MAX_REFUSAL_MESSAGE_LENGTH
    ? message.slice(0, MAX_REFUSAL_MESSAGE_LENGTH)
    : message
}

/** Builds the canonical digest entry for a version metadata record. */
export function historyDigestEntry(meta: VersionMeta): HistoryDigestEntry {
  return {
    versionId: meta.versionId,
    parentVersionId: meta.parentVersionId,
    contentHash: meta.contentHash,
    authorId: meta.authorId,
    authorName: meta.authorName,
    createdAt: meta.createdAt,
    reason: meta.reason,
    ...(meta.restoredFromVersionId === undefined
      ? {}
      : { restoredFromVersionId: meta.restoredFromVersionId }),
    ...(meta.lineage === undefined ? {} : { lineage: meta.lineage }),
  }
}

/**
 * Chains one digest step. Pass `null` for the root entry to apply the
 * domain-separated first step.
 */
export async function chainHistoryDigest(
  previousDigest: string | null,
  entry: HistoryDigestEntry,
): Promise<string> {
  const canonicalEntry = canonicalJson(entry)
  const input =
    previousDigest === null
      ? `${HISTORY_DIGEST_DOMAIN}\n${canonicalEntry}`
      : `${previousDigest}\n${canonicalEntry}`
  return sha256Hex(encoder.encode(input))
}

export type HistoryPosition = {
  readonly meta: VersionMeta
  /** Its place in the whole history, from 1, counting versions left out. */
  readonly position: number
  readonly digest: string
}

/** The place and the running digest of the version after `last`. */
export async function nextHistoryPosition(
  last: HistoryPosition | undefined,
  meta: VersionMeta,
): Promise<HistoryPosition> {
  const gap = meta.leftOutBefore
  return {
    meta,
    position: (last?.position ?? 0) + (gap?.count ?? 0) + 1,
    digest: await chainHistoryDigest(
      gap?.digestAfter ?? last?.digest ?? null,
      historyDigestEntry(meta),
    ),
  }
}

/** The place and the running digest of every version in the ordered chain. */
export async function historyPositions(
  orderedVersions: readonly VersionMeta[],
): Promise<readonly HistoryPosition[]> {
  const positions: HistoryPosition[] = []
  for (const meta of orderedVersions) {
    positions.push(await nextHistoryPosition(positions.at(-1), meta))
  }
  return positions
}

/**
 * Computes the running history digest at `versionId` over the ordered chain.
 * Returns `null` when `versionId` is not present in the supplied chain.
 */
export async function computeHistoryDigest(
  orderedVersions: readonly VersionMeta[],
  versionId: string,
): Promise<HistoryDigest | null> {
  const index = orderedVersions.findIndex(
    (version) => version.versionId === versionId,
  )
  if (index === -1) return null
  const target = (
    await historyPositions(orderedVersions.slice(0, index + 1))
  ).at(-1)
  if (target === undefined) return null

  return {
    versionId,
    versionCount: target.position,
    contentHash: target.meta.contentHash,
    historyDigest: target.digest,
  }
}

/**
 * Validates a receipt's shape without touching storage. Malformed receipts
 * produce an `invalid_receipt` refusal instead of throwing.
 */
export function parseHistoryReceipt(input: unknown): HistoryReceiptShapeResult {
  const parsed = historyReceiptSchema.safeParse(input)
  if (parsed.success) return { valid: true, receipt: parsed.data }

  const first = parsed.error.issues[0]
  const path = first && first.path.length > 0 ? `${first.path.join('.')}: ` : ''
  const candidateVersionId = stringField(input, 'versionId')
  const versionId =
    candidateVersionId !== undefined &&
    candidateVersionId.length > 0 &&
    candidateVersionId.length <= 255
      ? candidateVersionId
      : undefined
  return {
    valid: false,
    refusal: {
      code: 'invalid_receipt',
      message: clipMessage(
        `The history receipt is malformed: ${path}${first?.message ?? 'invalid shape'}.`,
      ),
      ...(versionId === undefined ? {} : { versionId }),
    },
  }
}

function historyRewrittenRefusal(
  message: string,
  versionId: string,
): TrackerRefusal {
  return {
    code: 'history_rewritten',
    message: clipMessage(message),
    versionId,
  }
}

/**
 * Recomputes the history digest for a parsed receipt against the supplied
 * version metadata. The caller is responsible for loading versions and
 * mapping storage failures. Never throws for mismatches.
 */
export async function verifyReceiptAgainstVersions(
  receipt: HistoryReceipt,
  versions: readonly VersionMeta[],
): Promise<HistoryReceiptCheckResult> {
  const report = verifyVersionChain(versions)
  if (!report.isValid) {
    const first = report.issues[0]
    return {
      valid: false,
      refusal: first ?? {
        code: 'invalid_lineage',
        message: 'The document version history is invalid.',
      },
    }
  }

  const index = report.ordered.findIndex(
    (version) => version.versionId === receipt.versionId,
  )
  if (index === -1) {
    return {
      valid: false,
      refusal: {
        code: 'version_not_found',
        message: `Version ${receipt.versionId} was not found in the document history.`,
        versionId: receipt.versionId,
      },
    }
  }
  const meta = report.ordered[index]
  if (meta === undefined) {
    return {
      valid: false,
      refusal: {
        code: 'version_not_found',
        message: `Version ${receipt.versionId} was not found in the document history.`,
        versionId: receipt.versionId,
      },
    }
  }

  const digest = await computeHistoryDigest(report.ordered, receipt.versionId)
  if (digest === null) {
    return {
      valid: false,
      refusal: {
        code: 'version_not_found',
        message: `Version ${receipt.versionId} was not found in the document history.`,
        versionId: receipt.versionId,
      },
    }
  }

  if (receipt.versionCount !== digest.versionCount) {
    return {
      valid: false,
      refusal: historyRewrittenRefusal(
        `Receipt records version ${receipt.versionId} at position ${receipt.versionCount}, but the current history has it at position ${digest.versionCount}.`,
        receipt.versionId,
      ),
    }
  }
  if (receipt.contentHash !== digest.contentHash) {
    return {
      valid: false,
      refusal: historyRewrittenRefusal(
        `Receipt content hash for version ${receipt.versionId} does not match the current history.`,
        receipt.versionId,
      ),
    }
  }
  if (receipt.historyDigest !== digest.historyDigest) {
    return {
      valid: false,
      refusal: historyRewrittenRefusal(
        `The history digest for version ${receipt.versionId} does not match the receipt; earlier history has changed.`,
        receipt.versionId,
      ),
    }
  }

  return { valid: true, meta }
}
