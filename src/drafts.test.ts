import { describe, expect, it } from 'bun:test'
import { createSyntheticDocx, parseDocx } from '@scribo/ooxml'

import { createInMemoryDraftStore } from './drafts'
import { createInMemoryMilestoneStore } from './milestones'
import { createInMemoryVersionStore } from './storage'
import { createHistoryTracker } from './tracker'
import { docxFormat } from './formats/docx/format'

const PAY = 'The buyer must pay the price within thirty days of the invoice.'
const DELIVER = 'The seller must deliver the goods to the warehouse in Leeds.'
const SECRET = 'Each party must keep the terms of this agreement secret.'
const TERMS = [PAY, DELIVER, SECRET]
const change = (lines: readonly string[], from: string, to: string) =>
  lines.map((line) => line.replace(from, to))

async function setUp() {
  const store = createInMemoryVersionStore()
  const tracker = createHistoryTracker(store, {
    format: docxFormat,
    drafts: createInMemoryDraftStore(),
    milestones: createInMemoryMilestoneStore(),
  })
  const save = async (documentId: string, lines: readonly string[]) => {
    const versions = await store.listVersions(documentId).catch(() => [])
    return tracker.saveVersion({
      documentId,
      baseVersionId: versions.at(-1)?.versionId ?? null,
      bytes: await createSyntheticDocx([...lines]),
      reason: null,
    })
  }
  const textOf = async (documentId: string) => {
    const { bytes } = await store.loadVersion(documentId)
    const story = (await parseDocx(bytes)).model.stories.find(
      ({ kind }) => kind === 'document',
    )!
    return story.paragraphs
      .map(({ runs }) => runs.map(({ text }) => text).join(''))
      .filter((text) => text !== '')
  }
  const take = async (
    choices: Record<string, 'current' | 'draft' | 'combined'> = {},
  ) => {
    const { draftVersionId, currentVersionId } =
      await tracker.combineSeparateDraft({ draftId: 'draft' })
    return tracker.saveCombinedDraft({
      draftId: 'draft',
      draftVersionId,
      currentVersionId,
      choices,
      reason: 'Combined',
    })
  }
  const first = await save('main', TERMS)
  await tracker.startDraft({
    documentId: 'main',
    draftId: 'draft',
    reason: 'Started',
    authorId: 'dana',
    authorName: 'Dana',
  })
  return { store, tracker, save, textOf, take, first }
}

describe('separate drafts', () => {
  it('starts one from a version, with a history of its own', async () => {
    const { tracker, save, textOf, first } = await setUp()
    await save('draft', change(TERMS, 'Leeds', 'York'))
    expect(await textOf('main')).toEqual(TERMS)
    expect(await tracker.draftOf('draft')).toMatchObject({
      documentId: 'main',
      versionId: first.versionId,
      authorName: 'Dana',
      combined: null,
    })
    expect(await tracker.draftOf('main')).toBeNull()
    expect(await tracker.listDrafts('main')).toHaveLength(1)
  })

  it('does not start one over a document that exists', async () => {
    const { tracker, save, textOf } = await setUp()
    await save('other', ['Something else entirely.'])
    await expect(
      tracker.startDraft({
        documentId: 'main',
        draftId: 'other',
        reason: null,
      }),
    ).rejects.toMatchObject({ code: 'stale_base_version' })
    expect(await textOf('other')).toEqual(['Something else entirely.'])
    expect(await tracker.draftOf('other')).toBeNull()
  })

  it('combines both sets of changes into the next version', async () => {
    const { store, tracker, save, textOf, take } = await setUp()
    await save('main', change(TERMS, 'thirty', 'sixty'))
    await save('draft', change(TERMS, 'Leeds', 'York'))
    const saved = await take()
    expect(await textOf('main')).toEqual([
      PAY.replace('thirty', 'sixty'),
      DELIVER.replace('Leeds', 'York'),
      SECRET,
    ])
    expect(await store.listVersions('main')).toHaveLength(3)
    expect((await tracker.listHistory('main')).isValid).toBe(true)
    expect((await tracker.draftOf('draft'))!.combined).toMatchObject({
      versionId: saved.versionId,
    })
  })

  it('saves nothing until every clash has a choice', async () => {
    const { store, tracker, save, textOf, take } = await setUp()
    await save('main', change(TERMS, 'thirty', 'sixty'))
    await save('draft', change(TERMS, 'thirty', 'ninety'))
    const { items, undecided } = await tracker.combineSeparateDraft({
      draftId: 'draft',
    })
    expect(undecided).toBe(1)
    await expect(take()).rejects.toMatchObject({ code: 'undecided_changes' })
    expect(await store.listVersions('main')).toHaveLength(2)
    expect((await tracker.draftOf('draft'))!.combined).toBeNull()
    await take({ [items[0]!.id]: 'draft' })
    expect((await textOf('main'))[0]).toBe(PAY.replace('thirty', 'ninety'))
  })

  it('brings over only what is new the next time', async () => {
    const { tracker, save, textOf, take } = await setUp()
    await save('main', change(TERMS, 'thirty', 'sixty'))
    const ninety = change(TERMS, 'thirty', 'ninety')
    await save('draft', change(ninety, 'Leeds', 'York'))
    const asked = await tracker.combineSeparateDraft({ draftId: 'draft' })
    const clash = asked.items.find(({ choice }) => choice === null)!
    await take({ [clash.id]: 'current' })
    // What was turned down is not asked about again, and what was taken and
    // later undone does not come back.
    await save('main', change(TERMS, 'thirty', 'sixty'))
    const again = await tracker.combineSeparateDraft({ draftId: 'draft' })
    expect(again.items).toEqual([])
    await save(
      'draft',
      change(change(ninety, 'Leeds', 'York'), 'secret', 'private'),
    )
    const later = await tracker.combineSeparateDraft({ draftId: 'draft' })
    expect(later.items).toMatchObject([{ choice: 'draft' }])
    await take()
    expect(await textOf('main')).toEqual([
      PAY.replace('thirty', 'sixty'),
      DELIVER,
      SECRET.replace('secret', 'private'),
    ])
  })

  it('refuses choices made before either side changed again', async () => {
    const { store, tracker, save } = await setUp()
    await save('draft', change(TERMS, 'Leeds', 'York'))
    const { draftVersionId, currentVersionId } =
      await tracker.combineSeparateDraft({ draftId: 'draft' })
    const input = {
      draftId: 'draft',
      draftVersionId,
      currentVersionId,
      choices: {},
      reason: null,
    }
    await save('draft', change(TERMS, 'Leeds', 'Hull'))
    await expect(tracker.saveCombinedDraft(input)).rejects.toMatchObject({
      code: 'stale_base_version',
    })
    await save('main', change(TERMS, 'thirty', 'sixty'))
    const { draftVersionId: latest } = await tracker.combineSeparateDraft({
      draftId: 'draft',
    })
    await expect(
      tracker.saveCombinedDraft({ ...input, draftVersionId: latest }),
    ).rejects.toMatchObject({ code: 'stale_base_version' })
    expect(await store.listVersions('main')).toHaveLength(2)
  })

  it('leaves a final document alone, but can start from one', async () => {
    const { tracker, save } = await setUp()
    await save('draft', change(TERMS, 'Leeds', 'York'))
    await tracker.addMilestone({
      documentId: 'main',
      label: 'Signed',
      final: true,
    })
    await expect(
      tracker.combineSeparateDraft({ draftId: 'draft' }),
    ).rejects.toMatchObject({ code: 'document_final' })
    const { draft } = await tracker.startDraft({
      documentId: 'main',
      draftId: 'variation',
      reason: null,
    })
    expect(draft.documentId).toBe('main')
  })

  it('refuses what is not a draft, or when drafts are not kept', async () => {
    const { store, tracker } = await setUp()
    await expect(
      tracker.combineSeparateDraft({ draftId: 'main' }),
    ).rejects.toMatchObject({ code: 'document_not_found' })
    await expect(
      createHistoryTracker(store, { format: docxFormat }).listDrafts('main'),
    ).rejects.toMatchObject({ code: 'drafts_unavailable' })
  })
})
