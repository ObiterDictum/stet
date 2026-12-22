import { describe, expect, it } from 'bun:test'

import { TrackerRefusalError } from './errors'
import { createInMemoryMilestoneStore } from './milestones'
import { milestoneSchema, type Milestone } from './schema'
import {
  createInMemoryVersionStore,
  type VersionMeta,
  type VersionStore,
} from './storage'
import { createHistoryTracker } from './tracker'
import { docxFormat } from './formats/docx/format'

const encoder = new TextEncoder()

const TIME_1 = '2026-01-01T10:00:00.000Z'
const TIME_2 = '2026-01-02T10:00:00.000Z'
const TIME_3 = '2026-01-03T10:00:00.000Z'
const MILESTONE_TIME_1 = '2026-01-10T09:00:00.000Z'
const MILESTONE_TIME_2 = '2026-01-11T09:00:00.000Z'

function bytesOf(text: string): Uint8Array {
  return encoder.encode(text)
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

function createTamperableStore(base: VersionStore): {
  readonly store: VersionStore
  readonly hooks: {
    listVersions?: (versions: readonly VersionMeta[]) => readonly VersionMeta[]
  }
} {
  const hooks: {
    listVersions?: (versions: readonly VersionMeta[]) => readonly VersionMeta[]
  } = {}
  const store: VersionStore = {
    loadVersion: (documentId, versionId) =>
      base.loadVersion(documentId, versionId),
    listVersions: async (documentId) => {
      const versions = await base.listVersions(documentId)
      return hooks.listVersions ? hooks.listVersions(versions) : versions
    },
    saveVersion: (input) => base.saveVersion(input),
    restoreVersion: (input) => base.restoreVersion(input),
  }
  return { store, hooks }
}

function makeMilestone(id: string, label: string): Milestone {
  return {
    id,
    documentId: 'doc_store',
    versionId: 'ver_1',
    label,
    note: null,
    final: false,
    authorId: 'user_1',
    authorName: 'Ada Lovelace',
    createdAt: MILESTONE_TIME_1,
    receipt: {
      version: 1,
      documentId: 'doc_store',
      versionId: 'ver_1',
      versionCount: 1,
      contentHash: 'a'.repeat(64),
      historyDigest: 'b'.repeat(64),
      issuedAt: MILESTONE_TIME_1,
    },
  }
}

describe('in-memory milestone store', () => {
  it('stores copies, returns copies, and lists milestones in insertion order', async () => {
    const store = createInMemoryMilestoneStore()
    const first = makeMilestone('ms_1', 'First')
    const second = makeMilestone('ms_2', 'Second')

    const added = await store.addMilestone(first)
    expect(added).toEqual(first)
    expect(added).not.toBe(first)
    await store.addMilestone(second)

    expect(await store.listMilestones('other_doc')).toEqual([])
    const listed = await store.listMilestones('doc_store')
    expect(listed.map((milestone) => milestone.id)).toEqual(['ms_1', 'ms_2'])

    ;(first as { label: string }).label = 'Mutated input'
    ;(listed[0] as { label: string }).label = 'Mutated output'
    const listedAgain = await store.listMilestones('doc_store')
    expect(listedAgain[0]?.label).toBe('First')
    expect(listedAgain[1]?.label).toBe('Second')
  })
})

describe('tracker milestones', () => {
  it('adds milestones in insertion order and defaults to the latest version', async () => {
    const store = createInMemoryVersionStore({
      now: sequentialNow([TIME_1, TIME_2, TIME_3]),
    })
    let nextId = 0
    const tracker = createHistoryTracker(store, {
      format: docxFormat,
      milestones: createInMemoryMilestoneStore(),
      now: sequentialNow([MILESTONE_TIME_1, MILESTONE_TIME_2]),
      nextMilestoneId: () => {
        nextId += 1
        return `ms_${nextId}`
      },
    })
    const documentId = 'doc_milestones'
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
    const v3 = await tracker.saveVersion({
      documentId,
      baseVersionId: v2.versionId,
      bytes: bytesOf('three'),
      reason: 'Third',
    })

    const first = await tracker.addMilestone({
      documentId,
      label: '  Executed  ',
      note: 'Signed by both parties.',
      authorId: 'user_x',
      authorName: 'A. Smith',
    })
    expect(first).toEqual({
      id: 'ms_1',
      documentId,
      versionId: v3.versionId,
      label: 'Executed',
      note: 'Signed by both parties.',
      final: false,
      authorId: 'user_x',
      authorName: 'A. Smith',
      createdAt: MILESTONE_TIME_1,
      receipt: {
        version: 1,
        documentId,
        versionId: v3.versionId,
        versionCount: 3,
        contentHash: v3.contentHash,
        historyDigest: expect.stringMatching(/^[0-9a-f]{64}$/),
        issuedAt: MILESTONE_TIME_1,
      },
    })
    expect(milestoneSchema.parse(first)).toEqual(first)

    const second = await tracker.addMilestone({
      documentId,
      versionId: v1.versionId,
      label: 'Draft sent',
    })
    expect(second.id).toBe('ms_2')
    expect(second.versionId).toBe(v1.versionId)
    expect(second.note).toBeNull()
    expect(second.final).toBe(false)
    expect(second.authorId).toBe('local-user')
    expect(second.authorName).toBe('Local user')
    expect(second.createdAt).toBe(MILESTONE_TIME_2)
    expect(second.receipt.versionCount).toBe(1)
    expect(second.receipt.issuedAt).toBe(MILESTONE_TIME_2)

    expect(await tracker.listMilestones(documentId)).toEqual([first, second])

    const history = await tracker.listHistory(documentId)
    expect(history.milestones).toEqual([first, second])
    expect(history.isValid).toBe(true)
    expect(history.issues).toEqual([])
  })

  it('refuses duplicate labels regardless of case and surrounding whitespace', async () => {
    const store = createInMemoryVersionStore({ now: () => TIME_1 })
    const tracker = createHistoryTracker(store, {
      format: docxFormat,
      milestones: createInMemoryMilestoneStore(),
      now: () => MILESTONE_TIME_1,
    })
    const documentId = 'doc_label_conflict'
    const v1 = await tracker.saveVersion({
      documentId,
      baseVersionId: null,
      bytes: bytesOf('one'),
      reason: 'Initial',
    })
    await tracker.addMilestone({
      documentId,
      versionId: v1.versionId,
      label: 'Sent to counterparty',
    })

    await expectRefusal(
      tracker.addMilestone({
        documentId,
        versionId: v1.versionId,
        label: '  sent TO counterparty  ',
      }),
      'milestone_conflict',
    )
    expect(await tracker.listMilestones(documentId)).toHaveLength(1)
  })

  it('refuses empty or oversized labels and oversized notes', async () => {
    const store = createInMemoryVersionStore({ now: () => TIME_1 })
    const tracker = createHistoryTracker(store, {
      format: docxFormat,
      milestones: createInMemoryMilestoneStore(),
      now: () => MILESTONE_TIME_1,
    })
    const documentId = 'doc_invalid_milestone'
    const v1 = await tracker.saveVersion({
      documentId,
      baseVersionId: null,
      bytes: bytesOf('one'),
      reason: 'Initial',
    })

    await expectRefusal(
      tracker.addMilestone({ documentId, label: '   ' }),
      'invalid_milestone',
    )
    await expectRefusal(
      tracker.addMilestone({ documentId, label: 'x'.repeat(121) }),
      'invalid_milestone',
    )
    await expectRefusal(
      tracker.addMilestone({
        documentId,
        label: 'Valid label',
        note: 'n'.repeat(2_001),
      }),
      'invalid_milestone',
    )
    expect(await tracker.listMilestones(documentId)).toEqual([])

    const boundary = await tracker.addMilestone({
      documentId,
      versionId: v1.versionId,
      label: 'x'.repeat(120),
      note: 'n'.repeat(2_000),
    })
    expect(boundary.label).toHaveLength(120)
    expect(boundary.note).toHaveLength(2_000)
  })

  it('requires a final milestone to target the latest version and allows only one final milestone', async () => {
    const store = createInMemoryVersionStore({
      now: sequentialNow([TIME_1, TIME_2, TIME_3]),
    })
    const tracker = createHistoryTracker(store, {
      format: docxFormat,
      milestones: createInMemoryMilestoneStore(),
      now: () => MILESTONE_TIME_1,
    })
    const documentId = 'doc_final_rules'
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
    const v3 = await tracker.saveVersion({
      documentId,
      baseVersionId: v2.versionId,
      bytes: bytesOf('three'),
      reason: 'Third',
    })

    await expectRefusal(
      tracker.addMilestone({
        documentId,
        versionId: v1.versionId,
        label: 'Executed',
        final: true,
      }),
      'invalid_milestone',
      v1.versionId,
    )
    expect(await tracker.listMilestones(documentId)).toEqual([])

    const final = await tracker.addMilestone({
      documentId,
      label: 'Executed',
      final: true,
    })
    expect(final.final).toBe(true)
    expect(final.versionId).toBe(v3.versionId)

    await expectRefusal(
      tracker.addMilestone({
        documentId,
        label: 'Second final',
        final: true,
      }),
      'document_final',
    )
    await expectRefusal(
      tracker.addMilestone({ documentId, label: 'Later note' }),
      'document_final',
    )
    expect(await tracker.listMilestones(documentId)).toEqual([final])
  })

  it('locks saves and restores after a final milestone without touching version storage', async () => {
    const base = createInMemoryVersionStore({
      now: sequentialNow([TIME_1, TIME_2]),
    })
    let saveCalls = 0
    let restoreCalls = 0
    const countingStore: VersionStore = {
      loadVersion: (documentId, versionId) =>
        base.loadVersion(documentId, versionId),
      listVersions: (documentId) => base.listVersions(documentId),
      saveVersion: async (input) => {
        saveCalls += 1
        return base.saveVersion(input)
      },
      restoreVersion: async (input) => {
        restoreCalls += 1
        return base.restoreVersion(input)
      },
    }
    const tracker = createHistoryTracker(countingStore, {
      format: docxFormat,
      milestones: createInMemoryMilestoneStore(),
      now: () => MILESTONE_TIME_1,
    })
    const documentId = 'doc_final_lock'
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
    await tracker.addMilestone({
      documentId,
      label: 'Executed',
      final: true,
    })
    const before = await base.listVersions(documentId)
    saveCalls = 0
    restoreCalls = 0

    await expectRefusal(
      tracker.saveVersion({
        documentId,
        baseVersionId: v2.versionId,
        bytes: bytesOf('late edit'),
        reason: 'Late edit',
      }),
      'document_final',
    )
    await expectRefusal(
      tracker.restoreVersion({
        documentId,
        targetVersionId: v1.versionId,
        reason: 'Late restore',
      }),
      'document_final',
    )

    expect(saveCalls).toBe(0)
    expect(restoreCalls).toBe(0)
    expect(await base.listVersions(documentId)).toEqual(before)
  })

  it('refuses milestone features when no milestone store is configured', async () => {
    const store = createInMemoryVersionStore({ now: () => TIME_1 })
    const tracker = createHistoryTracker(store, { format: docxFormat })
    const documentId = 'doc_no_milestone_store'
    await tracker.saveVersion({
      documentId,
      baseVersionId: null,
      bytes: bytesOf('one'),
      reason: 'Initial',
    })

    await expectRefusal(
      tracker.addMilestone({ documentId, label: 'Executed' }),
      'milestones_unavailable',
    )
    await expectRefusal(
      tracker.listMilestones(documentId),
      'milestones_unavailable',
    )
    const history = await tracker.listHistory(documentId)
    expect(history.milestones).toEqual([])
    expect(history.isValid).toBe(true)
    expect(history.issues).toEqual([])
  })

  it('flags milestones whose embedded receipt no longer verifies in listHistory', async () => {
    const { store, hooks } = createTamperableStore(
      createInMemoryVersionStore({
        now: sequentialNow([TIME_1, TIME_2, TIME_3]),
      }),
    )
    const tracker = createHistoryTracker(store, {
      format: docxFormat,
      milestones: createInMemoryMilestoneStore(),
      now: () => MILESTONE_TIME_1,
    })
    const documentId = 'doc_milestone_tamper'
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
    await tracker.saveVersion({
      documentId,
      baseVersionId: v2.versionId,
      bytes: bytesOf('three'),
      reason: 'Third',
    })
    const milestone = await tracker.addMilestone({
      documentId,
      versionId: v2.versionId,
      label: 'Draft sent',
    })
    const clean = await tracker.listHistory(documentId)
    expect(clean.isValid).toBe(true)
    expect(clean.issues).toEqual([])
    expect(clean.milestones).toEqual([milestone])

    hooks.listVersions = (versions) =>
      versions.map((version) =>
        version.versionId === 'ver_1'
          ? { ...version, reason: 'Rewritten reason' }
          : version,
      )

    const tampered = await tracker.listHistory(documentId)
    expect(tampered.milestones).toEqual([milestone])
    expect(tampered.isValid).toBe(false)
    const issue = tampered.issues.find(
      (candidate) => candidate.code === 'history_rewritten',
    )
    expect(issue).toBeDefined()
    expect(issue?.versionId).toBe(v2.versionId)
  })
})
