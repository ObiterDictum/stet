import { describe, expect, it } from 'bun:test'

import type { DocumentVersionLineage } from '@scribo/contracts'
import { createInMemoryDocumentPersistenceAdapter } from '@scribo/core'

import { VersionStoreError } from '../../storage'
import { fromScriboPersistence, toScriboLineage } from './index'

const encoder = new TextEncoder()

function bytesOf(text: string): Uint8Array {
  return encoder.encode(text)
}

describe('Scribo persistence integration', () => {
  it('adapts Scribo persistence and converts its errors to VersionStoreError', async () => {
    const adapter = createInMemoryDocumentPersistenceAdapter({
      now: () => '2026-01-01T12:00:00.000Z',
    })
    const store = fromScriboPersistence(adapter)
    const lineage: DocumentVersionLineage = {
      version: 1,
      baseVersionId: 'ver_0',
      versionId: 'ver_1',
      acceptedOperations: [0],
      paragraphs: [],
    }
    expect(toScriboLineage(lineage)).toBe(lineage)

    const first = await store.saveVersion({
      documentId: 'doc_1',
      baseVersionId: null,
      bytes: bytesOf('one'),
      reason: 'Initial',
      lineage,
    })
    expect(first.versionId).toBe('ver_1')

    const second = await store.saveVersion({
      documentId: 'doc_1',
      baseVersionId: first.versionId,
      bytes: bytesOf('two'),
      reason: 'Edit',
    })
    expect(second.versionId).toBe('ver_2')

    const loaded = await store.loadVersion('doc_1', 'ver_1')
    expect(loaded.meta.lineage).toEqual(lineage)
    expect(
      (await store.listVersions('doc_1')).map((meta) => meta.versionId),
    ).toEqual(['ver_1', 'ver_2'])

    const restored = await store.restoreVersion({
      documentId: 'doc_1',
      targetVersionId: first.versionId,
      reason: 'Undo edit',
      expectedBaseVersionId: second.versionId,
    })
    expect(restored.versionId).toBe('ver_3')
    expect(restored.restoredFromVersionId).toBe('ver_1')

    let stale: unknown
    try {
      await store.restoreVersion({
        documentId: 'doc_1',
        targetVersionId: first.versionId,
        reason: 'Stale restore',
        expectedBaseVersionId: first.versionId,
      })
    } catch (error) {
      stale = error
    }
    expect(stale).toBeInstanceOf(VersionStoreError)
    expect((stale as VersionStoreError).code).toBe('stale_base_version')

    let missing: unknown
    try {
      await store.loadVersion('missing_doc')
    } catch (error) {
      missing = error
    }
    expect(missing).toBeInstanceOf(VersionStoreError)
    expect((missing as VersionStoreError).code).toBe('document_not_found')
  })
})
