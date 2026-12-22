import { describe, expect, it } from 'bun:test'
import { createHash } from 'node:crypto'

import { TrackerRefusalError } from './errors'
import { historyReceiptSchema, type HistoryReceipt } from './schema'
import {
  createInMemoryVersionStore,
  type VersionMeta,
  type VersionSnapshot,
  type VersionStore,
} from './storage'
import { createHistoryTracker } from './tracker'
import { docxFormat } from './formats/docx/format'

const encoder = new TextEncoder()

const TIME_1 = '2026-01-01T10:00:00.000Z'
const TIME_2 = '2026-01-02T10:00:00.000Z'
const TIME_3 = '2026-01-03T10:00:00.000Z'
const TIME_4 = '2026-01-04T10:00:00.000Z'
const ISSUED_AT = '2026-02-01T12:00:00.000Z'

function bytesOf(text: string): Uint8Array {
  return encoder.encode(text)
}

function nodeSha256Hex(data: string | Uint8Array): string {
  return createHash('sha256').update(data).digest('hex')
}

function canonicalJsonForTest(value: unknown): string {
  if (value === null) return 'null'
  if (typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJsonForTest(item)).join(',')}]`
  }
  const record = value as Record<string, unknown>
  const entries = Object.keys(record)
    .sort()
    .filter((key) => record[key] !== undefined)
    .map((key) => `${JSON.stringify(key)}:${canonicalJsonForTest(record[key])}`)
  return `{${entries.join(',')}}`
}

function sequentialNow(times: readonly string[]) {
  let index = 0
  return () => times[Math.min(index++, times.length - 1)] ?? TIME_1
}

async function expectRefusal(
  promise: Promise<unknown>,
  code: TrackerRefusalError['code'],
  versionId?: string,
): Promise<TrackerRefusalError> {
  try {
    await promise
  } catch (error) {
    expect(error).toBeInstanceOf(TrackerRefusalError)
    const refusal = error as TrackerRefusalError
    expect(refusal.code).toBe(code)
    if (versionId !== undefined) {
      expect(refusal.refusal.versionId).toBe(versionId)
    }
    return refusal
  }
  throw new Error(`Expected TrackerRefusalError(${code}).`)
}

type TamperHooks = {
  listVersions?: (versions: readonly VersionMeta[]) => readonly VersionMeta[]
  loadVersion?: (snapshot: VersionSnapshot) => VersionSnapshot
}

function createTamperableStore(base: VersionStore): {
  readonly store: VersionStore
  readonly hooks: TamperHooks
} {
  const hooks: TamperHooks = {}
  const store: VersionStore = {
    loadVersion: async (documentId, versionId) => {
      const snapshot = await base.loadVersion(documentId, versionId)
      return hooks.loadVersion
        ? hooks.loadVersion(snapshot)
        : { meta: snapshot.meta, bytes: new Uint8Array(snapshot.bytes) }
    },
    listVersions: async (documentId) => {
      const versions = await base.listVersions(documentId)
      return hooks.listVersions ? hooks.listVersions(versions) : versions
    },
    saveVersion: (input) => base.saveVersion(input),
    restoreVersion: (input) => base.restoreVersion(input),
  }
  return { store, hooks }
}

function receiptOf(
  receipt: HistoryReceipt,
  overrides: Partial<HistoryReceipt>,
): HistoryReceipt {
  return { ...receipt, ...overrides }
}

describe('history receipts', () => {
  it('round trips a receipt and keeps it valid as later versions are saved', async () => {
    const store = createInMemoryVersionStore({
      now: sequentialNow([TIME_1, TIME_2, TIME_3, TIME_4]),
    })
    const tracker = createHistoryTracker(store, {
      format: docxFormat,
      now: () => ISSUED_AT,
    })
    const documentId = 'doc_receipt_round_trip'

    const v1 = await tracker.saveVersion({
      documentId,
      baseVersionId: null,
      bytes: bytesOf('one'),
      reason: 'Initial',
      authorId: 'user_a',
      authorName: 'A. Smith',
    })
    const v2 = await tracker.saveVersion({
      documentId,
      baseVersionId: v1.versionId,
      bytes: bytesOf('two'),
      reason: 'Second',
      authorId: 'user_b',
      authorName: 'B. Jones',
    })
    await tracker.saveVersion({
      documentId,
      baseVersionId: v2.versionId,
      bytes: bytesOf('three'),
      reason: 'Third',
      authorId: 'user_c',
      authorName: 'C. Counsel',
    })

    const receiptV2 = await tracker.getHistoryReceipt(documentId, v2.versionId)
    expect(receiptV2).toEqual({
      version: 1,
      documentId,
      versionId: v2.versionId,
      versionCount: 2,
      contentHash: v2.contentHash,
      historyDigest: expect.stringMatching(/^[0-9a-f]{64}$/),
      issuedAt: ISSUED_AT,
    })
    expect(historyReceiptSchema.parse(receiptV2)).toEqual(receiptV2)
    expect(await tracker.verifyHistoryReceipt(receiptV2)).toEqual({
      valid: true,
    })

    const latestBeforeV4 = await tracker.getHistoryReceipt(documentId)
    expect(latestBeforeV4.versionId).toBe('ver_3')
    expect(latestBeforeV4.versionCount).toBe(3)

    const v4 = await tracker.saveVersion({
      documentId,
      baseVersionId: 'ver_3',
      bytes: bytesOf('four'),
      reason: 'Fourth',
      authorId: 'user_d',
      authorName: 'D. Partner',
    })
    expect(await tracker.verifyHistoryReceipt(receiptV2)).toEqual({
      valid: true,
    })

    const latestV4 = await tracker.getHistoryReceipt(documentId)
    expect(latestV4.versionId).toBe(v4.versionId)
    expect(latestV4.versionCount).toBe(4)
    expect(latestV4.historyDigest).not.toBe(latestBeforeV4.historyDigest)
    expect(latestV4.historyDigest).not.toBe(receiptV2.historyDigest)
    expect(await tracker.verifyHistoryReceipt(latestV4)).toEqual({
      valid: true,
    })

    const receiptV1 = await tracker.getHistoryReceipt(documentId, 'ver_1')
    expect(receiptV1.versionCount).toBe(1)
    expect(receiptV1.historyDigest).not.toBe(receiptV2.historyDigest)
    expect(await tracker.verifyHistoryReceipt(receiptV1)).toEqual({
      valid: true,
    })
  })

  it('computes the documented digest for a fixed two-version fixture', async () => {
    const bytes1 = bytesOf('first fixture bytes')
    const bytes2 = bytesOf('second fixture bytes')
    const store = createInMemoryVersionStore({
      now: sequentialNow([TIME_1, TIME_2]),
      hashBytes: async (bytes) => nodeSha256Hex(bytes),
      nextVersionId: (_documentId, versionNumber) => `ver_${versionNumber}`,
    })
    const tracker = createHistoryTracker(store, {
      format: docxFormat,
      now: () => ISSUED_AT,
    })
    const documentId = 'doc_digest_fixture'

    await tracker.saveVersion({
      documentId,
      baseVersionId: null,
      bytes: bytes1,
      reason: 'Initial',
      authorId: 'user_a',
      authorName: 'A. Smith',
    })
    await tracker.saveVersion({
      documentId,
      baseVersionId: 'ver_1',
      bytes: bytes2,
      reason: 'Second',
      authorId: 'user_b',
      authorName: 'B. Jones',
    })

    const entry1 = {
      versionId: 'ver_1',
      parentVersionId: null,
      contentHash: nodeSha256Hex(bytes1),
      authorId: 'user_a',
      authorName: 'A. Smith',
      createdAt: TIME_1,
      reason: 'Initial',
    }
    const entry2 = {
      versionId: 'ver_2',
      parentVersionId: 'ver_1',
      contentHash: nodeSha256Hex(bytes2),
      authorId: 'user_b',
      authorName: 'B. Jones',
      createdAt: TIME_2,
      reason: 'Second',
    }
    const digest1 = nodeSha256Hex(
      `document-history-v1\n${canonicalJsonForTest(entry1)}`,
    )
    const digest2 = nodeSha256Hex(`${digest1}\n${canonicalJsonForTest(entry2)}`)

    const receipt1 = await tracker.getHistoryReceipt(documentId, 'ver_1')
    expect(receipt1.historyDigest).toBe(digest1)
    expect(receipt1.contentHash).toBe(entry1.contentHash)

    const receipt2 = await tracker.getHistoryReceipt(documentId, 'ver_2')
    expect(receipt2.historyDigest).toBe(digest2)
    expect(receipt2.versionCount).toBe(2)
    expect(await tracker.verifyHistoryReceipt(receipt2)).toEqual({
      valid: true,
    })
  })

  it('includes restore provenance in the digest', async () => {
    const store = createInMemoryVersionStore({
      now: sequentialNow([TIME_1, TIME_2]),
      hashBytes: async (bytes) => nodeSha256Hex(bytes),
    })
    const tracker = createHistoryTracker(store, {
      format: docxFormat,
      now: () => ISSUED_AT,
    })
    const documentId = 'doc_digest_restore'
    const bytes = bytesOf('restorable bytes')
    const v1 = await tracker.saveVersion({
      documentId,
      baseVersionId: null,
      bytes,
      reason: 'Initial',
      authorId: 'user_a',
      authorName: 'A. Smith',
    })
    await tracker.restoreVersion({
      documentId,
      targetVersionId: v1.versionId,
      reason: 'Restore initial',
      authorId: 'user_b',
      authorName: 'B. Jones',
    })

    const entry1 = {
      versionId: 'ver_1',
      parentVersionId: null,
      contentHash: v1.contentHash,
      authorId: 'user_a',
      authorName: 'A. Smith',
      createdAt: TIME_1,
      reason: 'Initial',
    }
    const entry2 = {
      versionId: 'ver_2',
      parentVersionId: 'ver_1',
      contentHash: v1.contentHash,
      authorId: 'user_b',
      authorName: 'B. Jones',
      createdAt: TIME_2,
      reason: 'Restore initial',
      restoredFromVersionId: 'ver_1',
    }
    const digest1 = nodeSha256Hex(
      `document-history-v1\n${canonicalJsonForTest(entry1)}`,
    )
    const digest2 = nodeSha256Hex(`${digest1}\n${canonicalJsonForTest(entry2)}`)

    const receipt = await tracker.getHistoryReceipt(documentId)
    expect(receipt.versionId).toBe('ver_2')
    expect(receipt.historyDigest).toBe(digest2)
  })

  it('reports history_rewritten when earlier metadata is changed', async () => {
    const { store, hooks } = createTamperableStore(
      createInMemoryVersionStore({
        now: sequentialNow([TIME_1, TIME_2, TIME_3]),
      }),
    )
    const tracker = createHistoryTracker(store, {
      format: docxFormat,
      now: () => ISSUED_AT,
    })
    const documentId = 'doc_tamper_metadata'
    const v1 = await tracker.saveVersion({
      documentId,
      baseVersionId: null,
      bytes: bytesOf('one'),
      reason: 'Initial',
      authorId: 'user_a',
      authorName: 'A. Smith',
    })
    const v2 = await tracker.saveVersion({
      documentId,
      baseVersionId: v1.versionId,
      bytes: bytesOf('two'),
      reason: 'Second',
      authorId: 'user_b',
      authorName: 'B. Jones',
    })
    const v3 = await tracker.saveVersion({
      documentId,
      baseVersionId: v2.versionId,
      bytes: bytesOf('three'),
      reason: 'Third',
      authorId: 'user_c',
      authorName: 'C. Counsel',
    })
    const receipt = await tracker.getHistoryReceipt(documentId, v3.versionId)

    hooks.listVersions = (versions) =>
      versions.map((version) =>
        version.versionId === 'ver_1'
          ? { ...version, reason: 'Rewritten reason' }
          : version,
      )
    hooks.loadVersion = (snapshot) =>
      snapshot.meta.versionId === 'ver_1'
        ? {
            meta: { ...snapshot.meta, reason: 'Rewritten reason' },
            bytes: snapshot.bytes,
          }
        : snapshot

    const reasonResult = await tracker.verifyHistoryReceipt(receipt)
    expect(reasonResult.valid).toBe(false)
    if (!reasonResult.valid) {
      expect(reasonResult.refusal.code).toBe('history_rewritten')
      expect(reasonResult.refusal.versionId).toBe(v3.versionId)
    }

    hooks.listVersions = (versions) =>
      versions.map((version) =>
        version.versionId === 'ver_2'
          ? { ...version, authorName: 'Mallory' }
          : version,
      )
    const authorResult = await tracker.verifyHistoryReceipt(receipt)
    expect(authorResult.valid).toBe(false)
    if (!authorResult.valid) {
      expect(authorResult.refusal.code).toBe('history_rewritten')
      expect(authorResult.refusal.versionId).toBe(v3.versionId)
    }
  })

  it('reports integrity_mismatch when earlier bytes are swapped but the recorded hash is kept', async () => {
    const { store, hooks } = createTamperableStore(
      createInMemoryVersionStore({ now: sequentialNow([TIME_1, TIME_2]) }),
    )
    const tracker = createHistoryTracker(store, {
      format: docxFormat,
      now: () => ISSUED_AT,
    })
    const documentId = 'doc_tamper_bytes_only'
    const v1 = await tracker.saveVersion({
      documentId,
      baseVersionId: null,
      bytes: bytesOf('one'),
      reason: 'Initial',
    })
    const v2 = await tracker.saveVersion({
      documentId,
      baseVersionId: v1.versionId,
      bytes: bytesOf('two'),
      reason: 'Second',
    })
    const receipt = await tracker.getHistoryReceipt(documentId, v2.versionId)
    expect(await tracker.verifyHistoryReceipt(receipt)).toEqual({ valid: true })

    hooks.loadVersion = (snapshot) =>
      snapshot.meta.versionId === v1.versionId
        ? { meta: snapshot.meta, bytes: bytesOf('swapped') }
        : snapshot

    const result = await tracker.verifyHistoryReceipt(receipt)
    expect(result.valid).toBe(false)
    if (!result.valid) {
      expect(result.refusal.code).toBe('integrity_mismatch')
      expect(result.refusal.versionId).toBe(v1.versionId)
    }
  })

  it('reports history_rewritten when earlier bytes and content hash are both replaced', async () => {
    const { store, hooks } = createTamperableStore(
      createInMemoryVersionStore({
        now: sequentialNow([TIME_1, TIME_2, TIME_3]),
      }),
    )
    const tracker = createHistoryTracker(store, {
      format: docxFormat,
      now: () => ISSUED_AT,
    })
    const documentId = 'doc_tamper_consistent'
    const v1 = await tracker.saveVersion({
      documentId,
      baseVersionId: null,
      bytes: bytesOf('original one'),
      reason: 'Initial',
    })
    const v2 = await tracker.saveVersion({
      documentId,
      baseVersionId: v1.versionId,
      bytes: bytesOf('original two'),
      reason: 'Second',
    })
    const v3 = await tracker.saveVersion({
      documentId,
      baseVersionId: v2.versionId,
      bytes: bytesOf('original three'),
      reason: 'Third',
    })
    const receipt = await tracker.getHistoryReceipt(documentId, v3.versionId)

    const replacementBytes = bytesOf('rewritten one')
    const replacementHash = nodeSha256Hex(replacementBytes)
    hooks.listVersions = (versions) =>
      versions.map((version) =>
        version.versionId === 'ver_1'
          ? { ...version, contentHash: replacementHash }
          : version,
      )
    hooks.loadVersion = (snapshot) =>
      snapshot.meta.versionId === 'ver_1'
        ? {
            meta: { ...snapshot.meta, contentHash: replacementHash },
            bytes: replacementBytes,
          }
        : snapshot

    // The per-snapshot integrity check passes because bytes and hash match.
    const loaded = await tracker.loadVerifiedVersion(documentId, 'ver_1')
    expect(loaded.meta.contentHash).toBe(replacementHash)
    expect([...loaded.bytes]).toEqual([...replacementBytes])

    const result = await tracker.verifyHistoryReceipt(receipt)
    expect(result.valid).toBe(false)
    if (!result.valid) {
      expect(result.refusal.code).toBe('history_rewritten')
      expect(result.refusal.versionId).toBe(v3.versionId)
    }
  })

  it('refuses mismatched, malformed, and unknown receipts without throwing', async () => {
    const store = createInMemoryVersionStore({
      now: sequentialNow([TIME_1, TIME_2]),
    })
    const tracker = createHistoryTracker(store, {
      format: docxFormat,
      now: () => ISSUED_AT,
    })
    const documentId = 'doc_receipt_refusals'
    const v1 = await tracker.saveVersion({
      documentId,
      baseVersionId: null,
      bytes: bytesOf('one'),
      reason: 'Initial',
    })
    const v2 = await tracker.saveVersion({
      documentId,
      baseVersionId: v1.versionId,
      bytes: bytesOf('two'),
      reason: 'Second',
    })
    const receipt = await tracker.getHistoryReceipt(documentId, v2.versionId)

    const wrongPosition = await tracker.verifyHistoryReceipt(
      receiptOf(receipt, { versionCount: receipt.versionCount + 1 }),
    )
    expect(wrongPosition.valid).toBe(false)
    if (!wrongPosition.valid) {
      expect(wrongPosition.refusal.code).toBe('history_rewritten')
    }

    const wrongContentHash = await tracker.verifyHistoryReceipt(
      receiptOf(receipt, { contentHash: '0'.repeat(64) }),
    )
    expect(wrongContentHash.valid).toBe(false)
    if (!wrongContentHash.valid) {
      expect(wrongContentHash.refusal.code).toBe('history_rewritten')
    }

    const wrongDigest = await tracker.verifyHistoryReceipt(
      receiptOf(receipt, { historyDigest: '1'.repeat(64) }),
    )
    expect(wrongDigest.valid).toBe(false)
    if (!wrongDigest.valid) {
      expect(wrongDigest.refusal.code).toBe('history_rewritten')
    }

    const wrongVersionShape = await tracker.verifyHistoryReceipt({
      ...receipt,
      version: 2,
    } as unknown as HistoryReceipt)
    expect(wrongVersionShape.valid).toBe(false)
    if (!wrongVersionShape.valid) {
      expect(wrongVersionShape.refusal.code).toBe('invalid_receipt')
    }

    const extraField = await tracker.verifyHistoryReceipt({
      ...receipt,
      extra: true,
    } as unknown as HistoryReceipt)
    expect(extraField.valid).toBe(false)
    if (!extraField.valid) {
      expect(extraField.refusal.code).toBe('invalid_receipt')
    }

    const missingVersion = await tracker.verifyHistoryReceipt(
      receiptOf(receipt, { versionId: 'ver_missing' }),
    )
    expect(missingVersion.valid).toBe(false)
    if (!missingVersion.valid) {
      expect(missingVersion.refusal.code).toBe('version_not_found')
      expect(missingVersion.refusal.versionId).toBe('ver_missing')
    }

    const missingDocument = await tracker.verifyHistoryReceipt(
      receiptOf(receipt, { documentId: 'doc_missing' }),
    )
    expect(missingDocument.valid).toBe(false)
    if (!missingDocument.valid) {
      expect(missingDocument.refusal.code).toBe('document_not_found')
    }

    await expectRefusal(
      tracker.getHistoryReceipt(documentId, 'ver_missing'),
      'version_not_found',
      'ver_missing',
    )
  })

  it('refuses a receipt when the version snapshot integrity fails', async () => {
    const { store, hooks } = createTamperableStore(
      createInMemoryVersionStore({ now: () => TIME_1 }),
    )
    const tracker = createHistoryTracker(store, {
      format: docxFormat,
      now: () => ISSUED_AT,
    })
    const documentId = 'doc_receipt_snapshot'
    const v1 = await tracker.saveVersion({
      documentId,
      baseVersionId: null,
      bytes: bytesOf('one'),
      reason: 'Initial',
    })
    hooks.loadVersion = (snapshot) => {
      const bytes = new Uint8Array(snapshot.bytes)
      bytes[0] = (bytes[0] ?? 0) ^ 0xff
      return { meta: snapshot.meta, bytes }
    }
    await expectRefusal(
      tracker.getHistoryReceipt(documentId, v1.versionId),
      'integrity_mismatch',
      v1.versionId,
    )
  })
})
