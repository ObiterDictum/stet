import { describe, expect, it } from 'bun:test'

import {
  createInMemoryDocumentPersistenceAdapter,
  type DocumentPersistenceAdapter,
} from '@scribo/core'
import {
  applyDocumentEdits,
  createSyntheticDocx,
  parseDocx,
  serialiseDocx,
  type OoxmlDocument,
} from '@scribo/ooxml'

import {
  createEvidenceLink,
  createVersionAnchor,
  verifyVersionAnchor,
} from './anchors'
import { sha256Hex } from './chain'
import { TrackerRefusalError } from './errors'
import { createInMemoryVersionStore, type VersionStore } from './storage'
import { createHistoryTracker } from './tracker'

const TIME_1 = '2026-01-01T10:00:00.000Z'
const TIME_2 = '2026-01-02T10:00:00.000Z'
const TIME_3 = '2026-01-03T10:00:00.000Z'
const CREATED_AT = '2026-01-15T11:00:00.000Z'

function sequentialNow(times: readonly string[]) {
  let index = 0
  return () => times[Math.min(index++, times.length - 1)] ?? TIME_1
}

function paragraphsOf(document: OoxmlDocument) {
  return (
    document.model.stories.find((story) => story.kind === 'document')
      ?.paragraphs ?? []
  )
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

function sameBytes(left: Uint8Array, right: Uint8Array): boolean {
  return (
    left.byteLength === right.byteLength &&
    left.every((value, index) => value === right[index])
  )
}

describe('createHistoryTracker history and persistence', () => {
  it('saves versions, lists history oldest-first, resolves ancestry, and loads verified versions', async () => {
    const adapter = createInMemoryDocumentPersistenceAdapter({
      now: sequentialNow([TIME_1, TIME_2]),
    })
    const tracker = createHistoryTracker(adapter)
    const documentId = 'doc-history'
    const bytes1 = await createSyntheticDocx(['Version one.'])
    const bytes2 = await createSyntheticDocx(['Version two.'])

    const v1 = await tracker.saveVersion({
      documentId,
      baseVersionId: null,
      bytes: bytes1,
      reason: 'Initial version',
      authorId: 'user-a',
      authorName: 'A. Smith',
    })
    expect(v1).toEqual({
      versionId: 'ver_1',
      parentVersionId: null,
      contentHash: await sha256Hex(bytes1),
      authorId: 'user-a',
      authorName: 'A. Smith',
      createdAt: TIME_1,
      reason: 'Initial version',
    })

    const v2 = await tracker.saveVersion({
      documentId,
      baseVersionId: v1.versionId,
      bytes: bytes2,
      reason: 'Second version',
      authorId: 'user-b',
      authorName: 'B. Jones',
    })
    expect(v2).toEqual({
      versionId: 'ver_2',
      parentVersionId: 'ver_1',
      contentHash: await sha256Hex(bytes2),
      authorId: 'user-b',
      authorName: 'B. Jones',
      createdAt: TIME_2,
      reason: 'Second version',
    })

    const history = await tracker.listHistory(documentId)
    expect(history.documentId).toBe(documentId)
    expect(history.isValid).toBe(true)
    expect(history.issues).toEqual([])
    expect(history.rootVersionId).toBe('ver_1')
    expect(history.latestVersionId).toBe('ver_2')
    expect(history.versions.map((version) => version.versionId)).toEqual([
      'ver_1',
      'ver_2',
    ])
    expect(history.report.ordered.map((version) => version.versionId)).toEqual([
      'ver_1',
      'ver_2',
    ])

    const reversedAdapter: DocumentPersistenceAdapter = {
      loadVersion: (id, versionId) => adapter.loadVersion(id, versionId),
      saveVersion: (input) => adapter.saveVersion(input),
      listVersions: async (id) =>
        [...(await adapter.listVersions(id))].reverse(),
      restoreVersion: (input) => adapter.restoreVersion(input),
    }
    const reversedHistory =
      await createHistoryTracker(reversedAdapter).listHistory(documentId)
    expect(
      reversedHistory.versions.map((version) => version.versionId),
    ).toEqual(['ver_1', 'ver_2'])
    expect(reversedHistory.rootVersionId).toBe('ver_1')
    expect(reversedHistory.latestVersionId).toBe('ver_2')

    const ancestry = await tracker.getAncestry(documentId)
    expect(ancestry.map((version) => version.versionId)).toEqual([
      'ver_1',
      'ver_2',
    ])
    const rootAncestry = await tracker.getAncestry(documentId, 'ver_1')
    expect(rootAncestry.map((version) => version.versionId)).toEqual(['ver_1'])
    await expectRefusal(
      tracker.getAncestry(documentId, 'ver_missing'),
      'version_not_found',
      'ver_missing',
    )

    const latestSnapshot = await tracker.loadVerifiedVersion(documentId)
    expect(latestSnapshot.meta).toEqual(v2)
    expect(sameBytes(latestSnapshot.bytes, bytes2)).toBe(true)
    const firstSnapshot = await tracker.loadVerifiedVersion(documentId, 'ver_1')
    expect(firstSnapshot.meta).toEqual(v1)
    expect(sameBytes(firstSnapshot.bytes, bytes1)).toBe(true)
  })

  it('rejects an invalid lineage base and stale baseVersionId on save', async () => {
    const adapter = createInMemoryDocumentPersistenceAdapter({
      now: sequentialNow([TIME_1, TIME_2]),
    })
    const tracker = createHistoryTracker(adapter)
    const documentId = 'doc-save-conflict'
    const bytes1 = await createSyntheticDocx(['Version one.'])
    const bytes2 = await createSyntheticDocx(['Version two.'])
    const v1 = await tracker.saveVersion({
      documentId,
      baseVersionId: null,
      bytes: bytes1,
      reason: 'Initial',
    })

    await expectRefusal(
      tracker.saveVersion({
        documentId,
        baseVersionId: v1.versionId,
        bytes: bytes2,
        reason: 'Bad lineage',
        lineage: {
          version: 1,
          baseVersionId: 'ver_0',
          versionId: 'ver_2',
          acceptedOperations: [],
          paragraphs: [],
        },
      }),
      'invalid_lineage',
    )
    const afterInvalid = await tracker.listHistory(documentId)
    expect(afterInvalid.versions.map((version) => version.versionId)).toEqual([
      'ver_1',
    ])
    expect(afterInvalid.isValid).toBe(true)

    const v2 = await tracker.saveVersion({
      documentId,
      baseVersionId: v1.versionId,
      bytes: bytes2,
      reason: 'Second',
    })
    expect(v2.versionId).toBe('ver_2')

    await expectRefusal(
      tracker.saveVersion({
        documentId,
        baseVersionId: v1.versionId,
        bytes: await createSyntheticDocx(['Stale writer.']),
        reason: 'Stale',
      }),
      'stale_base_version',
    )
    const afterStale = await tracker.listHistory(documentId)
    expect(afterStale.versions.map((version) => version.versionId)).toEqual([
      'ver_1',
      'ver_2',
    ])
    expect(afterStale.isValid).toBe(true)
  })
})

describe('createHistoryTracker restoreVersion', () => {
  it('appends a new version copying the target bytes and leaves prior versions intact', async () => {
    const adapter = createInMemoryDocumentPersistenceAdapter({
      now: sequentialNow([TIME_1, TIME_2, TIME_3]),
    })
    const tracker = createHistoryTracker(adapter)
    const documentId = 'doc-restore'
    const bytes1 = await createSyntheticDocx(['Original version.'])
    const bytes2 = await createSyntheticDocx(['Updated version.'])
    const v1 = await tracker.saveVersion({
      documentId,
      baseVersionId: null,
      bytes: bytes1,
      reason: 'Initial',
    })
    const v2 = await tracker.saveVersion({
      documentId,
      baseVersionId: v1.versionId,
      bytes: bytes2,
      reason: 'Update',
    })
    const beforeVersions = await adapter.listVersions(documentId)

    const restored = await tracker.restoreVersion({
      documentId,
      targetVersionId: v1.versionId,
      reason: 'Restore original',
      authorId: 'user-c',
      authorName: 'C. Counsel',
      expectedBaseVersionId: v2.versionId,
    })

    expect(restored.meta).toEqual({
      versionId: 'ver_3',
      parentVersionId: 'ver_2',
      contentHash: v1.contentHash,
      authorId: 'user-c',
      authorName: 'C. Counsel',
      createdAt: TIME_3,
      reason: 'Restore original',
      restoredFromVersionId: v1.versionId,
    })
    expect(restored.targetVersionId).toBe(v1.versionId)
    expect(restored.restoredFromVersionId).toBe(v1.versionId)
    expect(restored.previousLatestVersionId).toBe(v2.versionId)
    expect(restored.identical).toBe(false)
    expect(restored.identicalContent).toBe(false)

    const restoredSnapshot = await tracker.loadVerifiedVersion(
      documentId,
      'ver_3',
    )
    expect(restoredSnapshot.meta.contentHash).toBe(v1.contentHash)
    expect(sameBytes(restoredSnapshot.bytes, bytes1)).toBe(true)

    const history = await tracker.listHistory(documentId)
    expect(history.versions.map((version) => version.versionId)).toEqual([
      'ver_1',
      'ver_2',
      'ver_3',
    ])
    expect(history.isValid).toBe(true)
    expect(history.versions[0]).toEqual(beforeVersions[0])
    expect(history.versions[1]).toEqual(beforeVersions[1])
    const snapshot1 = await tracker.loadVerifiedVersion(documentId, 'ver_1')
    const snapshot2 = await tracker.loadVerifiedVersion(documentId, 'ver_2')
    expect(sameBytes(snapshot1.bytes, bytes1)).toBe(true)
    expect(sameBytes(snapshot2.bytes, bytes2)).toBe(true)
  })

  it('reports identical-content restores and refuses when requested', async () => {
    const adapter = createInMemoryDocumentPersistenceAdapter({
      now: sequentialNow([TIME_1, TIME_2, TIME_3]),
    })
    const tracker = createHistoryTracker(adapter)
    const documentId = 'doc-identical'
    const bytes1 = await createSyntheticDocx(['Version one.'])
    const bytes2 = await createSyntheticDocx(['Version two.'])
    const v1 = await tracker.saveVersion({
      documentId,
      baseVersionId: null,
      bytes: bytes1,
      reason: 'Initial',
    })
    const v2 = await tracker.saveVersion({
      documentId,
      baseVersionId: v1.versionId,
      bytes: bytes2,
      reason: 'Second',
    })

    await expectRefusal(
      tracker.restoreVersion({
        documentId,
        targetVersionId: v2.versionId,
        reason: 'Refuse identical restore',
        expectedBaseVersionId: v2.versionId,
        refuseIdenticalContent: true,
      }),
      'identical_content',
      v2.versionId,
    )
    expect(
      (await tracker.listHistory(documentId)).versions.map(
        (version) => version.versionId,
      ),
    ).toEqual(['ver_1', 'ver_2'])

    const restored = await tracker.restoreVersion({
      documentId,
      targetVersionId: v2.versionId,
      reason: 'Restore latest content',
      expectedBaseVersionId: v2.versionId,
    })
    expect(restored.identical).toBe(true)
    expect(restored.identicalContent).toBe(true)
    expect(restored.meta.versionId).toBe('ver_3')
    expect(restored.meta.parentVersionId).toBe(v2.versionId)
    expect(restored.meta.contentHash).toBe(v2.contentHash)
    expect(restored.meta.restoredFromVersionId).toBe(v2.versionId)
    expect(restored.targetVersionId).toBe(v2.versionId)
    expect(restored.restoredFromVersionId).toBe(v2.versionId)
    expect(restored.previousLatestVersionId).toBe(v2.versionId)
    expect(
      (await tracker.listHistory(documentId)).versions.map(
        (version) => version.versionId,
      ),
    ).toEqual(['ver_1', 'ver_2', 'ver_3'])
  })

  it('rejects a restore with a stale expectedBaseVersionId without touching history', async () => {
    const adapter = createInMemoryDocumentPersistenceAdapter({
      now: sequentialNow([TIME_1, TIME_2]),
    })
    const tracker = createHistoryTracker(adapter)
    const documentId = 'doc-stale-restore'
    const bytes1 = await createSyntheticDocx(['Version one.'])
    const bytes2 = await createSyntheticDocx(['Version two.'])
    const v1 = await tracker.saveVersion({
      documentId,
      baseVersionId: null,
      bytes: bytes1,
      reason: 'Initial',
    })
    await tracker.saveVersion({
      documentId,
      baseVersionId: v1.versionId,
      bytes: bytes2,
      reason: 'Second',
    })

    await expectRefusal(
      tracker.restoreVersion({
        documentId,
        targetVersionId: v1.versionId,
        reason: 'Stale restore',
        expectedBaseVersionId: v1.versionId,
      }),
      'stale_base_version',
      v1.versionId,
    )
    const history = await tracker.listHistory(documentId)
    expect(history.versions.map((version) => version.versionId)).toEqual([
      'ver_1',
      'ver_2',
    ])
    const latest = await tracker.loadVerifiedVersion(documentId)
    expect(latest.meta.versionId).toBe('ver_2')
    expect(sameBytes(latest.bytes, bytes2)).toBe(true)
  })
})

describe('createHistoryTracker storage seam', () => {
  it('runs the same save, compare, restore and stale-restore cycle for both stores', async () => {
    const bytes1 = await createSyntheticDocx(['Original version.'])
    const bytes2 = await createSyntheticDocx(['Updated version.'])
    const storeFactories: readonly (readonly [string, () => VersionStore])[] = [
      [
        'tracker in-memory store',
        () =>
          createInMemoryVersionStore({
            now: sequentialNow([TIME_1, TIME_2, TIME_3]),
          }),
      ],
      [
        'Scribo persistence adapter',
        () =>
          createInMemoryDocumentPersistenceAdapter({
            now: sequentialNow([TIME_1, TIME_2, TIME_3]),
          }),
      ],
    ]

    const outcomes = []
    for (const [, createStore] of storeFactories) {
      const tracker = createHistoryTracker(createStore())
      const documentId = 'doc-storage-seam'
      const v1 = await tracker.saveVersion({
        documentId,
        baseVersionId: null,
        bytes: bytes1,
        reason: 'Initial',
      })
      const v2 = await tracker.saveVersion({
        documentId,
        baseVersionId: v1.versionId,
        bytes: bytes2,
        reason: 'Update',
      })
      const comparison = await tracker.compareVersions(
        documentId,
        v1.versionId,
        v2.versionId,
      )
      const restored = await tracker.restoreVersion({
        documentId,
        targetVersionId: v1.versionId,
        reason: 'Restore original',
        expectedBaseVersionId: v2.versionId,
      })
      let refusal: {
        readonly code: string
        readonly message: string
        readonly versionId?: string
      } | null = null
      try {
        await tracker.restoreVersion({
          documentId,
          targetVersionId: v1.versionId,
          reason: 'Stale restore',
          expectedBaseVersionId: v1.versionId,
        })
      } catch (error) {
        expect(error).toBeInstanceOf(TrackerRefusalError)
        const refusalError = error as TrackerRefusalError
        refusal = {
          code: refusalError.code,
          message: refusalError.message,
          ...(refusalError.refusal.versionId === undefined
            ? {}
            : { versionId: refusalError.refusal.versionId }),
        }
      }
      outcomes.push({
        versionIds: [v1.versionId, v2.versionId],
        comparison: {
          equal: comparison.equal,
          summary: comparison.summary,
        },
        restored: {
          versionId: restored.meta.versionId,
          parentVersionId: restored.meta.parentVersionId,
          restoredFromVersionId: restored.meta.restoredFromVersionId,
          previousLatestVersionId: restored.previousLatestVersionId,
          identical: restored.identical,
          identicalContent: restored.identicalContent,
        },
        refusal,
      })
    }

    expect(outcomes[0]).toEqual(outcomes[1])
    expect(outcomes[0]?.refusal?.code).toBe('stale_base_version')
  })
})

describe('createHistoryTracker compare and blame', () => {
  it('compares versions and resolves paragraph and sentence blame', async () => {
    const adapter = createInMemoryDocumentPersistenceAdapter({
      now: sequentialNow([TIME_1, TIME_2]),
    })
    const tracker = createHistoryTracker(adapter)
    const documentId = 'doc-compare-blame'
    const bytes1 = await createSyntheticDocx([
      { text: 'First sentence. Second sentence.', paraId: 'AAAAAAAA' },
      { text: 'Second paragraph.', paraId: 'BBBBBBBB' },
    ])
    const v1 = await tracker.saveVersion({
      documentId,
      baseVersionId: null,
      bytes: bytes1,
      reason: 'Initial',
      authorId: 'user-a',
      authorName: 'A. Smith',
    })

    const nextDocument = await parseDocx(bytes1)
    const firstParagraph = paragraphsOf(nextDocument)[0]
    const firstRun = firstParagraph?.runs[0]
    if (!firstParagraph || !firstRun) throw new Error('Paragraph is missing.')
    applyDocumentEdits(nextDocument, [
      {
        type: 'replace_run_text',
        runId: firstRun.id,
        text: 'First sentence. Changed sentence.',
      },
    ])
    const bytes2 = await serialiseDocx(nextDocument)
    const v2 = await tracker.saveVersion({
      documentId,
      baseVersionId: v1.versionId,
      bytes: bytes2,
      reason: 'Updated first paragraph',
      authorId: 'user-b',
      authorName: 'B. Jones',
    })

    const comparison = await tracker.compareVersions(
      documentId,
      v1.versionId,
      v2.versionId,
    )
    expect(comparison.equal).toBe(false)
    expect(comparison.fromVersionId).toBe(v1.versionId)
    expect(comparison.toVersionId).toBe(v2.versionId)
    expect(
      comparison.paragraphs.find((item) => item.kind === 'modified'),
    ).toMatchObject({
      sourceParaId: 'AAAAAAAA',
      fromText: 'First sentence. Second sentence.',
      toText: 'First sentence. Changed sentence.',
    })
    expect(comparison.summary.modified).toBe(1)
    expect(comparison.summary.unchanged).toBe(1)

    const blame = await tracker.blameVersion(documentId)
    expect(blame.latestVersionId).toBe(v2.versionId)
    const blamedFirst = blame.paragraphs.find(
      (paragraph) => paragraph.sourceParaId === 'AAAAAAAA',
    )
    expect(blamedFirst).toMatchObject({
      changeSource: 'version_save',
      author: 'B. Jones',
      versionId: v2.versionId,
      date: TIME_2,
      resolved: true,
    })
    const blamedSecond = blame.paragraphs.find(
      (paragraph) => paragraph.sourceParaId === 'BBBBBBBB',
    )
    expect(blamedSecond).toMatchObject({
      changeSource: 'initial_version',
      author: 'A. Smith',
      versionId: v1.versionId,
      date: TIME_1,
      resolved: true,
      text: 'Second paragraph.',
    })

    const paragraphId = blamedFirst?.paragraphId ?? ''
    const paragraphBlame = await tracker.blameParagraph(
      documentId,
      v2.versionId,
      paragraphId,
    )
    expect(paragraphBlame.paragraphId).toBe(paragraphId)
    expect(paragraphBlame.text).toBe('First sentence. Changed sentence.')
    expect(paragraphBlame.changeSource).toBe('version_save')

    const sentenceZero = await tracker.blameSentence(
      documentId,
      v2.versionId,
      paragraphId,
      0,
    )
    expect(sentenceZero).toMatchObject({
      sentenceIndex: 0,
      text: 'First sentence.',
      changeSource: 'initial_version',
      author: 'A. Smith',
    })
    const sentenceOne = await tracker.blameSentence(
      documentId,
      v2.versionId,
      paragraphId,
      1,
    )
    expect(sentenceOne).toMatchObject({
      sentenceIndex: 1,
      text: 'Changed sentence.',
      changeSource: 'version_save',
      author: 'B. Jones',
    })

    await expectRefusal(
      tracker.blameParagraph(documentId, v2.versionId, 'para-missing'),
      'unresolvable_identity',
    )
    await expectRefusal(
      tracker.blameSentence(documentId, v2.versionId, paragraphId, 99),
      'unresolvable_identity',
    )
  })
})

describe('version anchors and evidence links', () => {
  it('creates and verifies anchors, reporting mismatches explicitly', async () => {
    const adapter = createInMemoryDocumentPersistenceAdapter({
      now: () => TIME_1,
    })
    const tracker = createHistoryTracker(adapter)
    const documentId = 'doc-anchor'
    const bytes = await createSyntheticDocx([
      { text: 'Anchored content.', paraId: 'AAAAAAAA' },
    ])
    const meta = await tracker.saveVersion({
      documentId,
      baseVersionId: null,
      bytes,
      reason: 'Initial',
      authorId: 'user-a',
      authorName: 'A. Smith',
    })

    const anchor = createVersionAnchor(documentId, meta, {
      storyPartName: 'word/document.xml',
      paragraphId: 'para-w14-AAAAAAAA',
      sentenceIndex: 0,
      startOffset: 0,
      endOffset: 8,
    })
    expect(anchor).toEqual({
      documentId,
      versionId: meta.versionId,
      contentHash: meta.contentHash,
      locator: {
        storyPartName: 'word/document.xml',
        paragraphId: 'para-w14-AAAAAAAA',
        sentenceIndex: 0,
        startOffset: 0,
        endOffset: 8,
      },
    })

    const versions = await adapter.listVersions(documentId)
    expect(verifyVersionAnchor(anchor, versions)).toEqual({
      valid: true,
      meta,
    })
    expect(await tracker.verifyAnchor(anchor)).toEqual({ valid: true, meta })

    const missingVersion = await tracker.verifyAnchor({
      ...anchor,
      versionId: 'ver_missing',
    })
    expect(missingVersion.valid).toBe(false)
    if (!missingVersion.valid) {
      expect(missingVersion.refusal.code).toBe('version_not_found')
      expect(missingVersion.refusal.versionId).toBe('ver_missing')
    }

    const driftedHash = await tracker.verifyAnchor({
      ...anchor,
      contentHash: '0'.repeat(64),
    })
    expect(driftedHash.valid).toBe(false)
    if (!driftedHash.valid) {
      expect(driftedHash.refusal.code).toBe('anchor_mismatch')
      expect(driftedHash.refusal.versionId).toBe(meta.versionId)
    }

    const documentMismatch = await tracker.verifyAnchor(anchor, {
      documentId: 'doc-other',
    })
    expect(documentMismatch.valid).toBe(false)
    if (!documentMismatch.valid) {
      expect(documentMismatch.refusal.code).toBe('anchor_mismatch')
      expect(documentMismatch.refusal.message).toContain(documentId)
    }
    expect(
      verifyVersionAnchor(anchor, versions, { documentId: 'doc-other' }).valid,
    ).toBe(false)
  })

  it('refuses tampered bytes and invalid locators when verifying anchors', async () => {
    const adapter = createInMemoryDocumentPersistenceAdapter({
      now: () => TIME_1,
    })
    const tracker = createHistoryTracker(adapter)
    const documentId = 'doc-anchor-invalid'
    const bytes = await createSyntheticDocx([
      { text: 'Anchored content.', paraId: 'AAAAAAAA' },
    ])
    const meta = await tracker.saveVersion({
      documentId,
      baseVersionId: null,
      bytes,
      reason: 'Initial',
      authorId: 'user-a',
      authorName: 'A. Smith',
    })
    const anchor = createVersionAnchor(documentId, meta, {
      storyPartName: 'word/document.xml',
      paragraphId: 'para-w14-AAAAAAAA',
      sentenceIndex: 0,
      startOffset: 0,
      endOffset: 8,
    })

    const tamperingAdapter: DocumentPersistenceAdapter = {
      loadVersion: async (id: string, versionId?: string) => {
        const snapshot = await adapter.loadVersion(id, versionId)
        const copy = new Uint8Array(snapshot.bytes)
        copy[0] = (copy[0] ?? 0) ^ 0xff
        return { meta: snapshot.meta, bytes: copy }
      },
      saveVersion: (input) => adapter.saveVersion(input),
      listVersions: (id) => adapter.listVersions(id),
      restoreVersion: (input) => adapter.restoreVersion(input),
    }
    const tampered =
      await createHistoryTracker(tamperingAdapter).verifyAnchor(anchor)
    expect(tampered.valid).toBe(false)
    if (!tampered.valid) {
      expect(tampered.refusal.code).toBe('integrity_mismatch')
      expect(tampered.refusal.versionId).toBe(meta.versionId)
    }

    const invalidLocators = [
      { storyPartName: 'word/missing.xml' },
      { paragraphId: 'para-missing' },
      {
        storyPartName: 'word/document.xml',
        paragraphId: 'para-w14-AAAAAAAA',
        sentenceIndex: 5,
      },
      {
        storyPartName: 'word/document.xml',
        paragraphId: 'para-w14-AAAAAAAA',
        startOffset: 0,
        endOffset: 999,
      },
    ]
    for (const locator of invalidLocators) {
      const result = await tracker.verifyAnchor({ ...anchor, locator })
      expect(result.valid).toBe(false)
      if (!result.valid) {
        expect(result.refusal.code).toBe('unresolvable_identity')
        expect(result.refusal.versionId).toBe(meta.versionId)
      }
    }
  })

  it('creates evidence links for every evidence kind', async () => {
    const adapter = createInMemoryDocumentPersistenceAdapter({
      now: () => TIME_1,
    })
    const tracker = createHistoryTracker(adapter)
    const documentId = 'doc-evidence'
    const bytes = await createSyntheticDocx(['Evidence content.'])
    const meta = await tracker.saveVersion({
      documentId,
      baseVersionId: null,
      bytes,
      reason: 'Initial',
    })
    const anchor = createVersionAnchor(documentId, meta)

    for (const kind of [
      'verify',
      'redact',
      'agent',
      'comment',
      'audit',
    ] as const) {
      const link = createEvidenceLink({
        id: `evidence-${kind}`,
        kind,
        anchor,
        createdAt: CREATED_AT,
        summary: `Synthetic ${kind} evidence.`,
      })
      expect(link).toEqual({
        id: `evidence-${kind}`,
        kind,
        anchor,
        createdAt: CREATED_AT,
        summary: `Synthetic ${kind} evidence.`,
      })
    }
  })
})
