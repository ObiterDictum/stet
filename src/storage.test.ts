import { describe, expect, it } from 'bun:test'

import type { DocumentVersionLineage } from '@scribo/contracts'
import { createInMemoryDocumentPersistenceAdapter } from '@scribo/core'

import {
  createInMemoryVersionStore,
  isVersionStoreErrorLike,
  VersionStoreError,
  type VersionStore,
  type VersionStoreErrorCode,
} from './storage'

const encoder = new TextEncoder()

function bytesOf(text: string): Uint8Array {
  return encoder.encode(text)
}

async function expectVersionStoreError(
  promise: Promise<unknown>,
  code: VersionStoreErrorCode,
) {
  try {
    await promise
  } catch (error) {
    expect(error).toBeInstanceOf(VersionStoreError)
    expect((error as VersionStoreError).code).toBe(code)
    return
  }
  throw new Error(`Expected VersionStoreError with code ${code}.`)
}

describe('in-memory version store', () => {
  it('saves an initial version with a SHA-256 content hash and null parent', async () => {
    const store = createInMemoryVersionStore({
      now: () => '2026-01-01T12:00:00.000Z',
    })

    const meta = await store.saveVersion({
      documentId: 'doc_1',
      baseVersionId: null,
      bytes: bytesOf('hello'),
      reason: 'Initial import',
    })

    expect(meta).toEqual({
      versionId: 'ver_1',
      parentVersionId: null,
      contentHash:
        '2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824',
      authorId: 'local-user',
      authorName: 'Local user',
      createdAt: '2026-01-01T12:00:00.000Z',
      reason: 'Initial import',
    })
    expect(await store.listVersions('doc_1')).toEqual([meta])

    const snapshot = await store.loadVersion('doc_1')
    expect(snapshot.meta).toEqual(meta)
    expect([...snapshot.bytes]).toEqual([...bytesOf('hello')])
  })

  it('appends sequential versions against the current head', async () => {
    const store = createInMemoryVersionStore()
    const first = await store.saveVersion({
      documentId: 'doc_1',
      baseVersionId: null,
      bytes: bytesOf('one'),
      reason: 'First',
    })
    const second = await store.saveVersion({
      documentId: 'doc_1',
      baseVersionId: first.versionId,
      bytes: bytesOf('two'),
      reason: 'Second',
    })

    expect(second.versionId).toBe('ver_2')
    expect(second.parentVersionId).toBe('ver_1')
    expect(second.contentHash).not.toBe(first.contentHash)

    const versions = await store.listVersions('doc_1')
    expect(versions.map((version) => version.versionId)).toEqual([
      'ver_1',
      'ver_2',
    ])

    expect([...(await store.loadVersion('doc_1')).bytes]).toEqual([
      ...bytesOf('two'),
    ])
    expect([...(await store.loadVersion('doc_1', 'ver_1')).bytes]).toEqual([
      ...bytesOf('one'),
    ])
  })

  it('rejects a stale base version instead of overwriting history', async () => {
    const store = createInMemoryVersionStore()
    const first = await store.saveVersion({
      documentId: 'doc_1',
      baseVersionId: null,
      bytes: bytesOf('one'),
      reason: null,
    })
    const second = await store.saveVersion({
      documentId: 'doc_1',
      baseVersionId: first.versionId,
      bytes: bytesOf('two'),
      reason: null,
    })

    await expectVersionStoreError(
      store.saveVersion({
        documentId: 'doc_1',
        baseVersionId: first.versionId,
        bytes: bytesOf('stale writer'),
        reason: null,
      }),
      'stale_base_version',
    )
    await expectVersionStoreError(
      store.saveVersion({
        documentId: 'doc_1',
        baseVersionId: null,
        bytes: bytesOf('second initial save'),
        reason: null,
      }),
      'stale_base_version',
    )

    const versions = await store.listVersions('doc_1')
    expect(versions.map((version) => version.versionId)).toEqual([
      first.versionId,
      second.versionId,
    ])
    expect([...(await store.loadVersion('doc_1')).bytes]).toEqual([
      ...bytesOf('two'),
    ])
  })

  it('allows only one concurrent save from the same base version', async () => {
    const store = createInMemoryVersionStore()
    const first = await store.saveVersion({
      documentId: 'doc_1',
      baseVersionId: null,
      bytes: bytesOf('one'),
      reason: null,
    })

    const results = await Promise.allSettled([
      store.saveVersion({
        documentId: 'doc_1',
        baseVersionId: first.versionId,
        bytes: bytesOf('writer a'),
        reason: 'a',
      }),
      store.saveVersion({
        documentId: 'doc_1',
        baseVersionId: first.versionId,
        bytes: bytesOf('writer b'),
        reason: 'b',
      }),
    ])

    const fulfilled = results.filter((result) => result.status === 'fulfilled')
    const rejected = results.filter((result) => result.status === 'rejected')
    expect(fulfilled).toHaveLength(1)
    expect(rejected).toHaveLength(1)
    const reason = (rejected[0] as PromiseRejectedResult).reason
    expect(reason).toBeInstanceOf(VersionStoreError)
    expect((reason as VersionStoreError).code).toBe('stale_base_version')
    expect(await store.listVersions('doc_1')).toHaveLength(2)
  })

  it('isolates stored snapshots from caller mutations', async () => {
    const store = createInMemoryVersionStore()
    const original = new Uint8Array([1, 2, 3, 4])
    const lineage: DocumentVersionLineage = {
      version: 1,
      baseVersionId: 'ver_0',
      versionId: 'ver_1',
      acceptedOperations: [0],
      paragraphs: [],
    }

    const pending = store.saveVersion({
      documentId: 'doc_1',
      baseVersionId: null,
      bytes: original,
      reason: 'Original',
      lineage,
    })
    original[0] = 99
    lineage.acceptedOperations.push(7)
    const saved = await pending

    original[3] = 88
    const loaded = await store.loadVersion('doc_1')
    expect([...loaded.bytes]).toEqual([1, 2, 3, 4])
    expect(loaded.meta.lineage).toEqual({
      version: 1,
      baseVersionId: 'ver_0',
      versionId: 'ver_1',
      acceptedOperations: [0],
      paragraphs: [],
    })
    expect(saved.lineage).toEqual({
      version: 1,
      baseVersionId: 'ver_0',
      versionId: 'ver_1',
      acceptedOperations: [0],
      paragraphs: [],
    })

    loaded.bytes[1] = 77
    ;(
      loaded.meta.lineage as DocumentVersionLineage | undefined
    )?.acceptedOperations.push(42)
    Object.assign(loaded.meta, { reason: 'tampered' })
    const listed = await store.listVersions('doc_1')
    Object.assign(listed[0]!, { reason: 'also tampered' })

    const reloaded = await store.loadVersion('doc_1')
    expect([...reloaded.bytes]).toEqual([1, 2, 3, 4])
    expect(reloaded.meta.reason).toBe('Original')
    expect(reloaded.meta.lineage).toEqual({
      version: 1,
      baseVersionId: 'ver_0',
      versionId: 'ver_1',
      acceptedOperations: [0],
      paragraphs: [],
    })
    expect((await store.listVersions('doc_1'))[0]?.reason).toBe('Original')
  })

  it('restores a target as a new head version without mutating prior history', async () => {
    const store = createInMemoryVersionStore()
    const first = await store.saveVersion({
      documentId: 'doc_1',
      baseVersionId: null,
      bytes: bytesOf('one'),
      reason: 'Initial',
    })
    const second = await store.saveVersion({
      documentId: 'doc_1',
      baseVersionId: first.versionId,
      bytes: bytesOf('two'),
      reason: 'Edit',
    })
    const beforeRestore = await store.listVersions('doc_1')

    const restored = await store.restoreVersion({
      documentId: 'doc_1',
      targetVersionId: first.versionId,
      reason: 'Undo edit',
    })

    expect(restored.versionId).toBe('ver_3')
    expect(restored.parentVersionId).toBe(second.versionId)
    expect(restored.contentHash).toBe(first.contentHash)
    expect(restored.reason).toBe('Undo edit')
    expect(restored.restoredFromVersionId).toBe(first.versionId)

    const versions = await store.listVersions('doc_1')
    expect(versions.map((version) => version.versionId)).toEqual([
      'ver_1',
      'ver_2',
      'ver_3',
    ])
    expect(versions.slice(0, 2)).toEqual([...beforeRestore])
    expect([...(await store.loadVersion('doc_1')).bytes]).toEqual([
      ...bytesOf('one'),
    ])
    expect([...(await store.loadVersion('doc_1', 'ver_1')).bytes]).toEqual([
      ...bytesOf('one'),
    ])
    expect([...(await store.loadVersion('doc_1', 'ver_2')).bytes]).toEqual([
      ...bytesOf('two'),
    ])

    const chained = await store.restoreVersion({
      documentId: 'doc_1',
      targetVersionId: 'ver_2',
      reason: 'Redo edit',
    })
    expect(chained.versionId).toBe('ver_4')
    expect(chained.parentVersionId).toBe('ver_3')
    expect(chained.restoredFromVersionId).toBe('ver_2')
    expect([...(await store.loadVersion('doc_1')).bytes]).toEqual([
      ...bytesOf('two'),
    ])
    expect(await store.listVersions('doc_1')).toHaveLength(4)
  })

  it('restores against a matching expected base version', async () => {
    const store = createInMemoryVersionStore()
    const first = await store.saveVersion({
      documentId: 'doc_1',
      baseVersionId: null,
      bytes: bytesOf('one'),
      reason: 'Initial',
    })
    const second = await store.saveVersion({
      documentId: 'doc_1',
      baseVersionId: first.versionId,
      bytes: bytesOf('two'),
      reason: 'Edit',
    })

    const restored = await store.restoreVersion({
      documentId: 'doc_1',
      targetVersionId: first.versionId,
      reason: 'Undo edit',
      expectedBaseVersionId: second.versionId,
    })

    expect(restored.versionId).toBe('ver_3')
    expect(restored.parentVersionId).toBe(second.versionId)
    expect([...(await store.loadVersion('doc_1')).bytes]).toEqual([
      ...bytesOf('one'),
    ])
    expect(await store.listVersions('doc_1')).toHaveLength(3)
  })

  it('rejects a restore with a stale expected base version without changing history', async () => {
    const store = createInMemoryVersionStore()
    const first = await store.saveVersion({
      documentId: 'doc_1',
      baseVersionId: null,
      bytes: bytesOf('one'),
      reason: 'Initial',
    })
    const second = await store.saveVersion({
      documentId: 'doc_1',
      baseVersionId: first.versionId,
      bytes: bytesOf('two'),
      reason: 'Edit',
    })
    const beforeRestore = await store.listVersions('doc_1')

    await expectVersionStoreError(
      store.restoreVersion({
        documentId: 'doc_1',
        targetVersionId: first.versionId,
        reason: 'Stale restore',
        expectedBaseVersionId: first.versionId,
      }),
      'stale_base_version',
    )

    expect(await store.listVersions('doc_1')).toEqual(beforeRestore)
    expect(await store.listVersions('doc_1')).toHaveLength(2)
    const snapshot = await store.loadVersion('doc_1')
    expect(snapshot.meta.versionId).toBe(second.versionId)
    expect([...snapshot.bytes]).toEqual([...bytesOf('two')])
  })

  it('reports missing documents and versions explicitly', async () => {
    const store = createInMemoryVersionStore()
    await store.saveVersion({
      documentId: 'doc_1',
      baseVersionId: null,
      bytes: bytesOf('one'),
      reason: null,
    })

    await expectVersionStoreError(
      store.loadVersion('missing_doc'),
      'document_not_found',
    )
    await expectVersionStoreError(
      store.listVersions('missing_doc'),
      'document_not_found',
    )
    await expectVersionStoreError(
      store.restoreVersion({
        documentId: 'missing_doc',
        targetVersionId: 'ver_1',
        reason: null,
      }),
      'document_not_found',
    )
    await expectVersionStoreError(
      store.saveVersion({
        documentId: 'missing_doc',
        baseVersionId: 'ver_1',
        bytes: bytesOf('one'),
        reason: null,
      }),
      'document_not_found',
    )
    await expectVersionStoreError(
      store.loadVersion('doc_1', 'ver_missing'),
      'version_not_found',
    )
    await expectVersionStoreError(
      store.restoreVersion({
        documentId: 'doc_1',
        targetVersionId: 'ver_missing',
        reason: null,
      }),
      'version_not_found',
    )
  })

  it('accepts custom author, clock, hash and version-id options', async () => {
    const store = createInMemoryVersionStore({
      authorId: 'usr_default',
      authorName: 'Default Author',
      now: () => '2026-02-03T04:05:06.000Z',
      hashBytes: async (bytes) => `custom-${String(bytes.length)}`,
      nextVersionId: (documentId, versionNumber) =>
        `${documentId}-v${String(versionNumber)}`,
    })

    const first = await store.saveVersion({
      documentId: 'doc_2',
      baseVersionId: null,
      bytes: new Uint8Array([1, 2, 3]),
      reason: null,
    })
    expect(first).toEqual({
      versionId: 'doc_2-v1',
      parentVersionId: null,
      contentHash: 'custom-3',
      authorId: 'usr_default',
      authorName: 'Default Author',
      createdAt: '2026-02-03T04:05:06.000Z',
      reason: null,
    })

    const second = await store.saveVersion({
      documentId: 'doc_2',
      baseVersionId: first.versionId,
      bytes: new Uint8Array([1, 2]),
      reason: 'Override author',
      authorId: 'usr_override',
      authorName: 'Override Author',
    })
    expect(second.versionId).toBe('doc_2-v2')
    expect(second.contentHash).toBe('custom-2')
    expect(second.authorId).toBe('usr_override')
    expect(second.authorName).toBe('Override Author')
  })

  it('is structurally compatible with the Scribo persistence adapter', async () => {
    const adapter = createInMemoryDocumentPersistenceAdapter({
      now: () => '2026-01-01T12:00:00.000Z',
    })
    const store: VersionStore = adapter

    const saved = await store.saveVersion({
      documentId: 'doc_1',
      baseVersionId: null,
      bytes: bytesOf('one'),
      reason: 'Initial',
    })
    expect(saved.versionId).toBe('ver_1')
    expect([...(await store.loadVersion('doc_1')).bytes]).toEqual([
      ...bytesOf('one'),
    ])
    expect(
      (await store.listVersions('doc_1')).map((meta) => meta.versionId),
    ).toEqual(['ver_1'])

    let refusal: unknown
    try {
      await store.loadVersion('missing_doc')
    } catch (error) {
      refusal = error
    }
    expect(isVersionStoreErrorLike(refusal)).toBe(true)
    expect((refusal as { readonly code: string }).code).toBe(
      'document_not_found',
    )
  })

  it('recognises storage errors by type and by error code', () => {
    expect(
      isVersionStoreErrorLike(
        new VersionStoreError('stale_base_version', 'Stale.'),
      ),
    ).toBe(true)
    expect(
      isVersionStoreErrorLike(
        Object.assign(new Error('Not found.'), {
          code: 'version_not_found',
        }),
      ),
    ).toBe(true)
    expect(isVersionStoreErrorLike(new Error('Unrelated.'))).toBe(false)
    expect(isVersionStoreErrorLike({ code: 'stale_base_version' })).toBe(false)
    expect(isVersionStoreErrorLike(null)).toBe(false)
  })
})
