import { describe, expect, it } from 'bun:test'
import { DocumentFormatError } from '../model'

import type { AnchorVerificationResult } from '../anchors'
import type { BlameOptions, DocumentBlame } from '../blame'
import type { CompareVersionsOptions, VersionComparison } from '../compare'
import { TrackerRefusalError } from '../errors'
import type { HistoryReceipt, Milestone, VersionAnchor } from '../schema'
import type { VersionMeta, VersionStore } from '../storage'
import {
  createHistoryTracker,
  type AddMilestoneInput,
  type DocumentHistoryTracker,
  type HistoryListing,
  type HistoryReceiptVerificationResult,
  type RestoreResult,
} from '../tracker'
import {
  createHistoryTrackerController,
  type HistoryTrackerState,
} from './use-history-tracker'
import { createInMemoryVersionStore, VersionStoreError } from '../storage'
import { docxFormat } from '../formats/docx/format'

const encoder = new TextEncoder()
const DOCUMENT_ID = 'doc_1'
const CONTENT_HASH = 'a'.repeat(64)

function bytesOf(text: string): Uint8Array {
  return encoder.encode(text)
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const buffer = new ArrayBuffer(bytes.byteLength)
  new Uint8Array(buffer).set(bytes)
  const digest = await globalThis.crypto.subtle.digest('SHA-256', buffer)
  return [...new Uint8Array(digest)]
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('')
}

function metaOf(
  versionId: string,
  parentVersionId: string | null = null,
  contentHash = CONTENT_HASH,
): VersionMeta {
  return {
    versionId,
    parentVersionId,
    contentHash,
    authorId: 'user_1',
    authorName: 'Ada Lovelace',
    createdAt: '2026-01-01T00:00:00.000Z',
    reason: null,
  }
}

function listingOf(
  versions: readonly VersionMeta[],
  milestones: readonly Milestone[] = [],
): HistoryListing {
  const rootVersionId = versions[0]?.versionId ?? null
  const latestVersionId = versions.at(-1)?.versionId ?? null
  const report = {
    isValid: true,
    rootVersionId,
    latestVersionId,
    ordered: versions,
    issues: [],
  }
  return {
    documentId: DOCUMENT_ID,
    versions,
    rootVersionId,
    latestVersionId,
    isValid: true,
    issues: [],
    report,
    milestones,
  }
}

function comparisonOf(
  fromVersionId = 'ver_1',
  toVersionId = 'ver_2',
): VersionComparison {
  return {
    fromVersionId,
    toVersionId,
    paragraphs: [],
    tables: [],
    attributedChanges: [],
    nonStoryChanges: [],
    refusals: [],
    summary: {
      totalParagraphs: 0,
      unchanged: 0,
      added: 0,
      removed: 0,
      modified: 0,
      reformatted: 0,
      moved: 0,
      renumbered: 0,
      tables: {
        total: 0,
        unchanged: 0,
        added: 0,
        removed: 0,
        modified: 0,
      },
      trackedChanges: 0,
      refusals: 0,
    },
  }
}

function blameOf(latestVersionId = 'ver_2'): DocumentBlame {
  return {
    versions: [{ versionId: latestVersionId, contentHash: CONTENT_HASH }],
    latestVersionId,
    paragraphs: [],
    sentences: [],
    refusals: [],
  }
}

function restoreOf(): RestoreResult {
  return {
    meta: metaOf('ver_3', 'ver_2'),
    targetVersionId: 'ver_1',
    restoredFromVersionId: 'ver_1',
    previousLatestVersionId: 'ver_2',
    identical: false,
    identicalContent: false,
  }
}

function receiptOf(versionId = 'ver_2'): HistoryReceipt {
  return {
    version: 1,
    documentId: DOCUMENT_ID,
    versionId,
    versionCount: 2,
    contentHash: CONTENT_HASH,
    historyDigest: CONTENT_HASH,
    issuedAt: '2026-01-02T00:00:00.000Z',
  }
}

function milestoneOf(overrides: Partial<Milestone> = {}): Milestone {
  const versionId = overrides.versionId ?? 'ver_2'
  return {
    id: 'ms_1',
    documentId: DOCUMENT_ID,
    versionId,
    label: 'Sent to counterparty',
    note: null,
    final: false,
    authorId: 'user_1',
    authorName: 'Ada Lovelace',
    createdAt: '2026-01-02T00:00:00.000Z',
    receipt: receiptOf(versionId),
    ...overrides,
  }
}

function createFakeTracker(
  overrides: Partial<DocumentHistoryTracker> = {},
): DocumentHistoryTracker {
  const unused = async (): Promise<never> => {
    throw new Error('unexpected tracker call')
  }
  return {
    listHistory: unused,
    getAncestry: unused,
    loadVerifiedVersion: unused,
    saveVersion: unused,
    reviewReturnedDraft: unused,
    combineDraft: unused,
    startDraft: unused,
    draftOf: unused,
    listDrafts: unused,
    combineSeparateDraft: unused,
    saveCombinedDraft: unused,
    restoreVersion: unused,
    compareVersions: unused,
    blameVersion: unused,
    blameParagraph: unused,
    blameSentence: unused,
    traceParagraphs: unused,
    followParagraph: unused,
    verifyAnchor: unused,
    getHistoryReceipt: unused,
    verifyHistoryReceipt: unused,
    addMilestone: unused,
    listMilestones: unused,
    ...overrides,
  }
}

interface Deferred<T> {
  readonly promise: Promise<T>
  readonly resolve: (value: T) => void
  readonly reject: (reason: unknown) => void
}

function deferred<T>(): Deferred<T> {
  let resolve: (value: T) => void = () => {}
  let reject: (reason: unknown) => void = () => {}
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

describe('history tracker controller', () => {
  it('starts idle with empty state', () => {
    const controller = createHistoryTrackerController({
      tracker: createFakeTracker(),
      documentId: DOCUMENT_ID,
    })

    expect(controller.getState()).toEqual({
      status: 'idle',
      history: null,
      comparison: null,
      blame: null,
      milestones: [],
      error: null,
    })
  })

  it('refreshes history and notifies subscribers across loading and ready', async () => {
    const history = listingOf([metaOf('ver_1'), metaOf('ver_2', 'ver_1')])
    const tracker = createFakeTracker({
      listHistory: async (documentId) => {
        expect(documentId).toBe(DOCUMENT_ID)
        return history
      },
    })
    const controller = createHistoryTrackerController({
      tracker,
      documentId: DOCUMENT_ID,
    })
    const statuses: string[] = []
    const unsubscribe = controller.subscribe(() => {
      statuses.push(controller.getState().status)
    })

    expect(await controller.refresh()).toBe(history)
    expect(controller.getState()).toEqual({
      status: 'ready',
      history,
      comparison: null,
      blame: null,
      milestones: [],
      error: null,
    })
    expect(statuses).toEqual(['loading', 'ready'])

    unsubscribe()
    await controller.refresh()
    expect(statuses).toEqual(['loading', 'ready'])
  })

  it('compares versions and preserves loaded history', async () => {
    const history = listingOf([metaOf('ver_1'), metaOf('ver_2', 'ver_1')])
    const comparison = comparisonOf()
    const received: Array<{
      documentId: string
      fromVersionId: string
      toVersionId: string
      options: CompareVersionsOptions | undefined
    }> = []
    const tracker = createFakeTracker({
      listHistory: async () => history,
      compareVersions: async (
        documentId,
        fromVersionId,
        toVersionId,
        options,
      ) => {
        received.push({ documentId, fromVersionId, toVersionId, options })
        return comparison
      },
    })
    const controller = createHistoryTrackerController({
      tracker,
      documentId: DOCUMENT_ID,
    })

    await controller.refresh()
    expect(await controller.compare('ver_1', 'ver_2', { strict: true })).toBe(
      comparison,
    )
    expect(received).toEqual([
      {
        documentId: DOCUMENT_ID,
        fromVersionId: 'ver_1',
        toVersionId: 'ver_2',
        options: { strict: true },
      },
    ])
    expect(controller.getState()).toEqual({
      status: 'ready',
      history,
      comparison,
      blame: null,
      milestones: [],
      error: null,
    })
  })

  it('loads blame for a requested version and options', async () => {
    const blame = blameOf()
    const received: Array<{
      documentId: string
      versionId: string | undefined
      options: BlameOptions | undefined
    }> = []
    const tracker = createFakeTracker({
      blameVersion: async (documentId, versionId, options) => {
        received.push({ documentId, versionId, options })
        return blame
      },
    })
    const controller = createHistoryTrackerController({
      tracker,
      documentId: DOCUMENT_ID,
    })

    expect(await controller.loadBlame('ver_1', { strict: true })).toBe(blame)
    expect(received).toEqual([
      {
        documentId: DOCUMENT_ID,
        versionId: 'ver_1',
        options: { strict: true },
      },
    ])
    expect(controller.getState()).toEqual({
      status: 'ready',
      history: null,
      comparison: null,
      blame,
      milestones: [],
      error: null,
    })
  })

  it('restores a version and refreshes history afterwards', async () => {
    const restored = restoreOf()
    const history = listingOf([
      metaOf('ver_1'),
      metaOf('ver_2', 'ver_1'),
      restored.meta,
    ])
    const events: string[] = []
    const tracker = createFakeTracker({
      listHistory: async () => {
        events.push('listHistory')
        return history
      },
      restoreVersion: async (input) => {
        events.push('restoreVersion')
        expect(input).toEqual({
          documentId: DOCUMENT_ID,
          targetVersionId: 'ver_1',
          reason: 'Undo edit',
        })
        return restored
      },
    })
    const controller = createHistoryTrackerController({
      tracker,
      documentId: DOCUMENT_ID,
    })

    expect(
      await controller.restore({
        targetVersionId: 'ver_1',
        reason: 'Undo edit',
      }),
    ).toBe(restored)
    expect(events).toEqual(['restoreVersion', 'listHistory'])
    expect(controller.getState()).toEqual({
      status: 'ready',
      history,
      comparison: null,
      blame: null,
      milestones: [],
      error: null,
    })
  })

  it('verifies an anchor and returns the result', async () => {
    const anchor: VersionAnchor = {
      documentId: DOCUMENT_ID,
      versionId: 'ver_1',
      contentHash: CONTENT_HASH,
    }
    const verification: AnchorVerificationResult = {
      valid: true,
      meta: metaOf('ver_1'),
    }
    const received: Array<{
      anchor: VersionAnchor
      options: { readonly documentId?: string } | undefined
    }> = []
    const tracker = createFakeTracker({
      verifyAnchor: async (candidate, options) => {
        received.push({ anchor: candidate, options })
        return verification
      },
    })
    const controller = createHistoryTrackerController({
      tracker,
      documentId: DOCUMENT_ID,
    })

    expect(
      await controller.verifyAnchor(anchor, { documentId: DOCUMENT_ID }),
    ).toBe(verification)
    expect(received).toEqual([
      {
        anchor,
        options: { documentId: DOCUMENT_ID },
      },
    ])
    expect(controller.getState()).toEqual({
      status: 'ready',
      history: null,
      comparison: null,
      blame: null,
      milestones: [],
      error: null,
    })
  })

  it('clears an error and restores the ready status when data exists', async () => {
    const history = listingOf([metaOf('ver_1')])
    const tracker = createFakeTracker({
      listHistory: async () => history,
      compareVersions: async () => {
        throw new TrackerRefusalError(
          'anchor_mismatch',
          'The version anchor does not match.',
        )
      },
    })
    const controller = createHistoryTrackerController({
      tracker,
      documentId: DOCUMENT_ID,
    })

    await controller.refresh()
    expect(await controller.compare('ver_1', 'ver_2')).toBeNull()
    expect(controller.getState().status).toBe('error')
    expect(controller.getState().error?.code).toBe('anchor_mismatch')

    controller.clearError()
    expect(controller.getState()).toEqual({
      status: 'ready',
      history,
      comparison: null,
      blame: null,
      milestones: [],
      error: null,
    })
  })

  it('clears an error back to idle when nothing has loaded', async () => {
    const tracker = createFakeTracker({
      listHistory: async () => {
        throw new VersionStoreError('document_not_found', 'boom')
      },
    })
    const controller = createHistoryTrackerController({
      tracker,
      documentId: DOCUMENT_ID,
    })

    await controller.refresh()
    expect(controller.getState().status).toBe('error')
    expect(controller.getState().error).toEqual({
      code: 'document_not_found',
      message: 'boom',
    })

    controller.clearError()
    expect(controller.getState()).toEqual({
      status: 'idle',
      history: null,
      comparison: null,
      blame: null,
      milestones: [],
      error: null,
    })
  })

  it('rethrows unexpected errors after clearing loading state', async () => {
    const history = listingOf([metaOf('ver_1')])
    const tracker = createFakeTracker({
      listHistory: async () => history,
      compareVersions: async () => {
        throw new Error('programming bug')
      },
    })
    const controller = createHistoryTrackerController({
      tracker,
      documentId: DOCUMENT_ID,
    })

    await controller.refresh()
    await expect(controller.compare('ver_1', 'ver_2')).rejects.toThrow(
      'programming bug',
    )
    expect(controller.getState()).toEqual({
      status: 'ready',
      history,
      comparison: null,
      blame: null,
      milestones: [],
      error: null,
    })
  })

  it('normalises a stale base version refusal and preserves history', async () => {
    const adapter = createInMemoryVersionStore({
      now: () => '2026-01-01T00:00:00.000Z',
    })
    const first = await adapter.saveVersion({
      documentId: DOCUMENT_ID,
      baseVersionId: null,
      bytes: bytesOf('one'),
      reason: 'Initial',
    })
    await adapter.saveVersion({
      documentId: DOCUMENT_ID,
      baseVersionId: first.versionId,
      bytes: bytesOf('two'),
      reason: 'Edit',
    })
    const controller = createHistoryTrackerController({
      tracker: createHistoryTracker(adapter, { format: docxFormat }),
      documentId: DOCUMENT_ID,
    })

    const history = await controller.refresh()
    expect(history?.versions).toHaveLength(2)
    const restored = await controller.restore({
      targetVersionId: first.versionId,
      reason: 'Stale restore',
      expectedBaseVersionId: first.versionId,
    })
    expect(restored).toBeNull()
    const state = controller.getState()
    expect(state.status).toBe('error')
    expect(state.error).toMatchObject({
      code: 'stale_base_version',
      versionId: first.versionId,
    })
    expect(state.history).toBe(history)
  })

  it('normalises a missing version refusal', async () => {
    const adapter = createInMemoryVersionStore()
    await adapter.saveVersion({
      documentId: DOCUMENT_ID,
      baseVersionId: null,
      bytes: bytesOf('one'),
      reason: 'Initial',
    })
    const controller = createHistoryTrackerController({
      tracker: createHistoryTracker(adapter, { format: docxFormat }),
      documentId: DOCUMENT_ID,
    })

    expect(
      await controller.restore({
        targetVersionId: 'ver_missing',
        reason: null,
      }),
    ).toBeNull()
    const state = controller.getState()
    expect(state.status).toBe('error')
    expect(state.error).toMatchObject({
      code: 'version_not_found',
      versionId: 'ver_missing',
    })
  })

  it('normalises an invalid package refusal during comparison', async () => {
    const invalidBytes = bytesOf('not a document package')
    const contentHash = await sha256Hex(invalidBytes)
    const firstMeta = metaOf('ver_1', null, contentHash)
    const secondMeta = metaOf('ver_2', 'ver_1', contentHash)
    const adapter: VersionStore = {
      loadVersion: async (_documentId, versionId) => ({
        meta: versionId === secondMeta.versionId ? secondMeta : firstMeta,
        bytes: new Uint8Array(invalidBytes),
      }),
      listVersions: async () => [firstMeta, secondMeta],
      saveVersion: async () => {
        throw new Error('unused')
      },
      restoreVersion: async () => {
        throw new Error('unused')
      },
    }
    const controller = createHistoryTrackerController({
      tracker: createHistoryTracker(adapter, { format: docxFormat }),
      documentId: DOCUMENT_ID,
    })

    expect(
      await controller.compare(firstMeta.versionId, secondMeta.versionId),
    ).toBeNull()
    const state = controller.getState()
    expect(state.status).toBe('error')
    expect(state.error).toMatchObject({
      code: 'invalid_package',
      versionId: firstMeta.versionId,
    })
  })

  it('normalises a raw persistence error thrown by the tracker', async () => {
    const tracker = createFakeTracker({
      compareVersions: async () => {
        throw new VersionStoreError(
          'stale_base_version',
          'The base version is stale.',
        )
      },
    })
    const controller = createHistoryTrackerController({
      tracker,
      documentId: DOCUMENT_ID,
    })

    expect(await controller.compare('ver_1', 'ver_2')).toBeNull()
    expect(controller.getState().error).toEqual({
      code: 'stale_base_version',
      message: 'The base version is stale.',
    })
  })

  it('normalises a raw format error thrown by the tracker', async () => {
    const tracker = createFakeTracker({
      compareVersions: async () => {
        throw new DocumentFormatError('Broken.', { code: 'invalid-package' })
      },
    })
    const controller = createHistoryTrackerController({
      tracker,
      documentId: DOCUMENT_ID,
    })

    expect(await controller.compare('ver_1', 'ver_2')).toBeNull()
    expect(controller.getState().error).toMatchObject({
      code: 'invalid_package',
    })
  })

  it('ignores an older refresh that settles after a newer refresh', async () => {
    const first = deferred<HistoryListing>()
    const second = deferred<HistoryListing>()
    let calls = 0
    const tracker = createFakeTracker({
      listHistory: () => {
        calls += 1
        return calls === 1 ? first.promise : second.promise
      },
    })
    const controller = createHistoryTrackerController({
      tracker,
      documentId: DOCUMENT_ID,
    })

    const stale = controller.refresh()
    const fresh = controller.refresh()
    const freshHistory = listingOf([metaOf('ver_2'), metaOf('ver_3', 'ver_2')])
    second.resolve(freshHistory)
    expect(await fresh).toBe(freshHistory)

    first.resolve(listingOf([metaOf('ver_1')]))
    expect(await stale).toBeNull()

    expect(controller.getState()).toEqual({
      status: 'ready',
      history: freshHistory,
      comparison: null,
      blame: null,
      milestones: [],
      error: null,
    })
  })

  it('does not let a concurrent refresh cancel an in-flight compare', async () => {
    const staleCompare = deferred<VersionComparison>()
    const freshHistory = listingOf([metaOf('ver_1'), metaOf('ver_2', 'ver_1')])
    const comparison = comparisonOf()
    const tracker = createFakeTracker({
      compareVersions: () => staleCompare.promise,
      listHistory: async () => freshHistory,
    })
    const controller = createHistoryTrackerController({
      tracker,
      documentId: DOCUMENT_ID,
    })

    const pendingCompare = controller.compare('ver_1', 'ver_2')
    expect(await controller.refresh()).toBe(freshHistory)
    staleCompare.resolve(comparison)
    expect(await pendingCompare).toBe(comparison)

    expect(controller.getState()).toEqual({
      status: 'ready',
      history: freshHistory,
      comparison,
      blame: null,
      milestones: [],
      error: null,
    })
  })

  it('ignores a failure from a superseded compare', async () => {
    const staleCompare = deferred<VersionComparison>()
    const freshCompare = deferred<VersionComparison>()
    let calls = 0
    const tracker = createFakeTracker({
      compareVersions: () => {
        calls += 1
        return calls === 1 ? staleCompare.promise : freshCompare.promise
      },
    })
    const controller = createHistoryTrackerController({
      tracker,
      documentId: DOCUMENT_ID,
    })

    const stale = controller.compare('ver_1', 'ver_2')
    const fresh = controller.compare('ver_1', 'ver_2')
    const comparison = comparisonOf()
    freshCompare.resolve(comparison)
    expect(await fresh).toBe(comparison)
    staleCompare.reject(
      new TrackerRefusalError('version_not_found', 'The version is missing.'),
    )
    expect(await stale).toBeNull()

    const state: HistoryTrackerState = controller.getState()
    expect(state).toEqual({
      status: 'ready',
      history: null,
      comparison,
      blame: null,
      milestones: [],
      error: null,
    })
  })

  it('returns a committed restore even when a newer refresh supersedes its history reload', async () => {
    const restored = restoreOf()
    const restoreHistory = deferred<HistoryListing>()
    const refreshHistory = deferred<HistoryListing>()
    let listHistoryCalls = 0
    let signalRestoreListStarted: () => void = () => {}
    const restoreListStarted = new Promise<void>((resolve) => {
      signalRestoreListStarted = resolve
    })
    const tracker = createFakeTracker({
      restoreVersion: async () => restored,
      listHistory: () => {
        listHistoryCalls += 1
        if (listHistoryCalls === 1) {
          signalRestoreListStarted()
          return restoreHistory.promise
        }
        return refreshHistory.promise
      },
    })
    const controller = createHistoryTrackerController({
      tracker,
      documentId: DOCUMENT_ID,
    })

    const restorePromise = controller.restore({
      targetVersionId: 'ver_1',
      reason: 'Undo edit',
    })
    await restoreListStarted
    const refreshPromise = controller.refresh()
    const freshHistory = listingOf([metaOf('ver_1'), metaOf('ver_2', 'ver_1')])
    refreshHistory.resolve(freshHistory)
    expect(await refreshPromise).toBe(freshHistory)

    restoreHistory.resolve(
      listingOf([metaOf('ver_1'), metaOf('ver_2', 'ver_1'), restored.meta]),
    )
    expect(await restorePromise).toBe(restored)
    expect(controller.getState()).toEqual({
      status: 'ready',
      history: freshHistory,
      comparison: null,
      blame: null,
      milestones: [],
      error: null,
    })
  })

  it('adds a milestone and refreshes history with milestones', async () => {
    const milestone = milestoneOf()
    const versions = [metaOf('ver_1'), metaOf('ver_2', 'ver_1')]
    const historyWithMilestone = listingOf(versions, [milestone])
    const received: AddMilestoneInput[] = []
    const events: string[] = []
    const tracker = createFakeTracker({
      addMilestone: async (input) => {
        events.push('addMilestone')
        received.push(input)
        return milestone
      },
      listHistory: async () => {
        events.push('listHistory')
        return historyWithMilestone
      },
    })
    const controller = createHistoryTrackerController({
      tracker,
      documentId: DOCUMENT_ID,
    })

    expect(
      await controller.addMilestone({
        versionId: 'ver_2',
        label: 'Sent to counterparty',
        note: 'Sent on 12 Dec.',
        final: false,
      }),
    ).toBe(milestone)
    expect(received).toEqual([
      {
        documentId: DOCUMENT_ID,
        versionId: 'ver_2',
        label: 'Sent to counterparty',
        note: 'Sent on 12 Dec.',
        final: false,
      },
    ])
    expect(events).toEqual(['addMilestone', 'listHistory'])
    expect(controller.getState()).toEqual({
      status: 'ready',
      history: historyWithMilestone,
      comparison: null,
      blame: null,
      milestones: [milestone],
      error: null,
    })
  })

  it('normalises a milestone refusal and preserves loaded history', async () => {
    const history = listingOf([metaOf('ver_1')])
    const tracker = createFakeTracker({
      listHistory: async () => history,
      addMilestone: async () => {
        throw new TrackerRefusalError(
          'document_final',
          'The document has a final version.',
        )
      },
    })
    const controller = createHistoryTrackerController({
      tracker,
      documentId: DOCUMENT_ID,
    })

    await controller.refresh()
    expect(
      await controller.addMilestone({ label: 'Executed', final: true }),
    ).toBeNull()
    expect(controller.getState()).toEqual({
      status: 'error',
      history,
      comparison: null,
      blame: null,
      milestones: [],
      error: {
        code: 'document_final',
        message: 'The document has a final version.',
      },
    })
  })

  it('fetches a history receipt for a version', async () => {
    const receipt = receiptOf('ver_1')
    const received: Array<{
      documentId: string
      versionId: string | undefined
    }> = []
    const tracker = createFakeTracker({
      getHistoryReceipt: async (documentId, versionId) => {
        received.push({ documentId, versionId })
        return receipt
      },
    })
    const controller = createHistoryTrackerController({
      tracker,
      documentId: DOCUMENT_ID,
    })

    expect(await controller.getReceipt('ver_1')).toBe(receipt)
    expect(received).toEqual([{ documentId: DOCUMENT_ID, versionId: 'ver_1' }])
    expect(controller.getState()).toEqual({
      status: 'ready',
      history: null,
      comparison: null,
      blame: null,
      milestones: [],
      error: null,
    })
  })

  it('verifies a history receipt and returns the result', async () => {
    const receipt = receiptOf()
    const verification: HistoryReceiptVerificationResult = { valid: true }
    const received: HistoryReceipt[] = []
    const tracker = createFakeTracker({
      verifyHistoryReceipt: async (candidate) => {
        received.push(candidate)
        return verification
      },
    })
    const controller = createHistoryTrackerController({
      tracker,
      documentId: DOCUMENT_ID,
    })

    expect(await controller.verifyReceipt(receipt)).toBe(verification)
    expect(received).toEqual([receipt])
    expect(controller.getState()).toEqual({
      status: 'ready',
      history: null,
      comparison: null,
      blame: null,
      milestones: [],
      error: null,
    })
  })

  it('ignores a superseded receipt response', async () => {
    const first = deferred<HistoryReceipt>()
    const second = deferred<HistoryReceipt>()
    let calls = 0
    const tracker = createFakeTracker({
      getHistoryReceipt: () => {
        calls += 1
        return calls === 1 ? first.promise : second.promise
      },
    })
    const controller = createHistoryTrackerController({
      tracker,
      documentId: DOCUMENT_ID,
    })

    const stale = controller.getReceipt('ver_1')
    const fresh = controller.getReceipt('ver_2')
    const freshReceipt = receiptOf('ver_2')
    second.resolve(freshReceipt)
    expect(await fresh).toBe(freshReceipt)

    first.resolve(receiptOf('ver_1'))
    expect(await stale).toBeNull()
    expect(controller.getState()).toEqual({
      status: 'ready',
      history: null,
      comparison: null,
      blame: null,
      milestones: [],
      error: null,
    })
  })
})
