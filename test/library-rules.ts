import { describe, expect, it } from 'bun:test'

import {
  collectHistory,
  createHistoryTracker,
  type DocumentLibrary,
} from '../src'
import { markdownFormat } from '../src/formats/markdown'

const text = (value: string) => new TextEncoder().encode(value)

export async function saved(
  library: DocumentLibrary,
  documentId: string,
  ...wordings: string[]
): Promise<readonly string[]> {
  const ids: string[] = []
  for (const wording of wordings) {
    const { versionId } = await library.store.saveVersion({
      documentId,
      baseVersionId: ids.at(-1) ?? null,
      bytes: text(wording),
      reason: wording,
      authorName: 'A. Smith',
    })
    ids.push(versionId)
  }
  return ids
}

export const trackerOf = (library: DocumentLibrary) =>
  createHistoryTracker(library.store, { ...library, format: markdownFormat })

/**
 * What every library has to do, wherever it is kept. `open` gives the same
 * library each time, as two apps using it at once would have it.
 */
export function describeLibrary(
  name: string,
  setUp: () => Promise<() => Promise<DocumentLibrary>>,
) {
  describe(`a library ${name}`, () => {
    it('keeps a history for every app that uses it', async () => {
      const open = await setUp()
      const [one, two] = [await open(), await open()]
      const [first, second] = await saved(one, 'lease', 'One', 'Two')
      await trackerOf(one).addMilestone({ documentId: 'lease', label: 'Sent' })
      const listing = await trackerOf(two).listHistory('lease')
      expect(listing.isValid).toBe(true)
      expect(listing.versions.map(({ versionId }) => versionId)).toEqual([
        first!,
        second!,
      ])
      expect(listing.milestones.map(({ label }) => label)).toEqual(['Sent'])
      const latest = await two.store.loadVersion('lease')
      expect(new TextDecoder().decode(latest.bytes)).toBe('Two')
      expect((await two.store.loadVersion('lease', first)).bytes).toEqual(
        text('One'),
      )
    })

    it('lets only one of two saves at once be next', async () => {
      const open = await setUp()
      const [base] = await saved(await open(), 'lease', 'One')
      const saves = await Promise.allSettled(
        Array.from({ length: 8 }, async (_, index) =>
          (await open()).store.saveVersion({
            documentId: 'lease',
            baseVersionId: base!,
            bytes: text(`Two, by ${String(index)}`),
            reason: null,
          }),
        ),
      )
      const refused = saves.filter((save) => save.status === 'rejected')
      expect(refused).toHaveLength(7)
      for (const { reason } of refused) {
        expect(reason).toMatchObject({ code: 'stale_base_version' })
      }
      expect(await (await open()).store.listVersions('lease')).toHaveLength(2)
    })

    it('refuses what does not follow the latest version', async () => {
      const library = await (await setUp())()
      const [first] = await saved(library, 'lease', 'One', 'Two')
      const save = (documentId: string, baseVersionId: string | null) =>
        library.store.saveVersion({
          documentId,
          baseVersionId,
          bytes: text('Three'),
          reason: null,
        })
      await expect(save('lease', first!)).rejects.toMatchObject({
        code: 'stale_base_version',
      })
      await expect(save('lease', null)).rejects.toMatchObject({
        code: 'stale_base_version',
      })
      await expect(save('other', first!)).rejects.toMatchObject({
        code: 'document_not_found',
      })
      await expect(
        library.store.loadVersion('lease', 'nope'),
      ).rejects.toMatchObject({ code: 'version_not_found' })
      await expect(library.store.listVersions('other')).rejects.toMatchObject({
        code: 'document_not_found',
      })
    })

    it('brings a version back as a new one', async () => {
      const library = await (await setUp())()
      const [first, second] = await saved(library, 'lease', 'One', 'Two')
      const { meta } = await trackerOf(library).restoreVersion({
        documentId: 'lease',
        targetVersionId: first!,
        expectedBaseVersionId: second!,
        reason: null,
      })
      expect(meta.restoredFromVersionId).toBe(first!)
      expect((await library.store.loadVersion('lease')).bytes).toEqual(
        text('One'),
      )
      await expect(
        library.store.restoreVersion({
          documentId: 'lease',
          targetVersionId: first!,
          expectedBaseVersionId: second!,
          reason: null,
        }),
      ).rejects.toMatchObject({ code: 'stale_base_version' })
    })

    it('keeps every milestone that two apps add at once', async () => {
      const open = await setUp()
      await saved(await open(), 'lease', 'One')
      const labels = ['A', 'B', 'C', 'D']
      await Promise.all(
        labels.map(async (label) =>
          trackerOf(await open()).addMilestone({ documentId: 'lease', label }),
        ),
      )
      const kept = await (await open()).milestones.listMilestones('lease')
      expect(kept.map(({ label }) => label).sort()).toEqual(labels)
    })

    it('knows which documents are drafts of which', async () => {
      const library = await (await setUp())()
      await saved(library, 'lease', 'One')
      const tracker = trackerOf(library)
      for (const draftId of ['first', 'second']) {
        await tracker.startDraft({ documentId: 'lease', draftId, reason: null })
      }
      expect(
        (await tracker.listDrafts('lease')).map(({ draftId }) => draftId),
      ).toEqual(['first', 'second'])
      await library.removeDocument('first')
      expect(await tracker.listDrafts('lease')).toHaveLength(1)
      expect(await tracker.draftOf('first')).toBeNull()
      expect(await tracker.draftOf('lease')).toBeNull()
    })

    it('lists, names and removes documents', async () => {
      const library = await (await setUp())()
      const lease = { documentId: 'lease', title: 'Lease', fileExtension: 'md' }
      await expect(library.describeDocument(lease)).rejects.toMatchObject({
        code: 'document_not_found',
      })
      await saved(library, 'lease', 'One')
      await saved(library, 'will', 'One')
      await library.describeDocument(lease)
      const { documents, unreadable } = await library.listDocuments()
      expect(unreadable).toEqual([])
      expect(documents).toHaveLength(2)
      expect(documents).toContainEqual(lease)
      expect(await library.findDocument('lease')).toEqual(lease)
      expect(await library.findDocument('other')).toBeNull()
      await library.removeDocument('will')
      expect((await library.listDocuments()).documents).toEqual([lease])
      await expect(library.store.loadVersion('will')).rejects.toMatchObject({
        code: 'document_not_found',
      })
      // The id is free again.
      await saved(library, 'will', 'Anew')
      expect(await library.store.listVersions('will')).toHaveLength(1)
      expect(await library.milestones.listMilestones('will')).toEqual([])
    })

    it('takes in a whole history, once', async () => {
      const from = await (await setUp())()
      await saved(from, 'lease', 'One', 'Two', 'One')
      await trackerOf(from).addMilestone({ documentId: 'lease', label: 'Sent' })
      const lease = { documentId: 'lease', title: 'Lease', fileExtension: 'md' }
      const history = await collectHistory(from, lease)
      const to = await (await setUp())()
      await to.addHistory(history)
      expect(await collectHistory(to, lease)).toEqual(history)
      expect((await to.listDocuments()).documents).toEqual([lease])
      await expect(to.addHistory(history)).rejects.toMatchObject({
        code: 'document_exists',
      })
    })

    it('does not take an id for a place', async () => {
      const library = await (await setUp())()
      const ids = ['../../outside', '..', 'a/b', 'A', 'a', 'CON', 'é\u0000']
      for (const id of ids) await saved(library, id, id)
      const { documents } = await library.listDocuments()
      expect(documents.map(({ documentId }) => documentId).sort()).toEqual(
        [...ids].sort(),
      )
    })
  })
}
