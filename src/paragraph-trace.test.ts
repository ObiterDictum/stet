import { describe, expect, it } from 'bun:test'
import {
  applyDocumentEdits,
  canonicaliseParagraphIdentities,
  createSyntheticDocx,
  parseDocx,
  serialiseDocx,
} from '@scribo/ooxml'

import type { DocumentFormat } from './model'
import { createInMemoryVersionStore } from './storage'
import { createHistoryTracker } from './tracker'
import { docxFormat } from './formats/docx/format'

const documentId = 'doc'
/** One paragraph a line, after its id if it has one: `a1|Payment is due.` */
const lines: DocumentFormat = {
  id: 'lines',
  read: async (bytes) => ({
    stories: [
      {
        id: 'body',
        kind: 'document',
        tables: [],
        paragraphs: new TextDecoder()
          .decode(bytes)
          .split('\n')
          .map((line) => {
            const [text, id] = line.split('|').reverse()
            return {
              text: text ?? '',
              formatSignature: '',
              ...(id ? { id, sourceId: id } : {}),
            }
          }),
      },
    ],
    changes: [],
    parts: [],
  }),
}

async function history(...versions: string[][]) {
  const tracker = createHistoryTracker(createInMemoryVersionStore(), {
    format: lines,
  })
  const ids: string[] = []
  const save = async (version: string[]) => {
    const { versionId } = await tracker.saveVersion({
      documentId,
      baseVersionId: ids.at(-1) ?? null,
      bytes: new TextEncoder().encode(version.join('\n')),
      reason: null,
    })
    ids.push(versionId)
  }
  for (const version of versions) await save(version)
  return {
    tracker,
    ids,
    save,
    /** Where a paragraph of one version is in another, by its wording. */
    follow: async (from: number, paragraphId: string, to?: number) => {
      const found = await tracker.followParagraph({
        documentId,
        versionId: ids[from]!,
        paragraphId,
        ...(to === undefined ? {} : { toVersionId: ids[to]! }),
      })
      if (found.status === 'present') return found.paragraph.text
      if (found.status === 'uncertain') {
        return { maybe: found.candidates.map(({ text }) => text) }
      }
      return found.status === 'removed'
        ? { removedIn: ids.indexOf(found.removedInVersionId) }
        : { addedIn: ids.indexOf(found.firstVersionId) }
    },
  }
}

const pay = 'The buyer must pay the price within thirty days.'
const deliver = 'The seller must deliver the goods to the warehouse.'
const secret = 'Each party must keep the terms secret.'

describe('following a paragraph through the history', () => {
  it('keeps hold of it as it is reworded and moved, both ways in time', async () => {
    const paid = pay.replace('thirty', 'sixty')
    const { follow, tracker, ids } = await history(
      [`1|${pay}`, `2|${deliver}`, `3|${secret}`],
      [`1|${paid}`, `2|${deliver}`, `3|${secret}`],
      // Word gives what is cut and pasted a new id.
      [`2|${deliver}`, `3|${secret}`, `9|${paid}`],
      [`2|${deliver}`, `3|${secret}`, '9|Payment terms are in Schedule 1.'],
    )
    expect(await follow(0, '1')).toBe('Payment terms are in Schedule 1.')
    expect(await follow(3, '9', 0)).toBe(pay)
    const { paragraphs } = await tracker.traceParagraphs(documentId, ids[2])
    expect(paragraphs[2]).toMatchObject({
      paragraphId: '9',
      firstVersionId: ids[0],
      textVersionId: ids[1],
      mayBe: [],
    })
  })

  it('keeps hold of all of them when every id is replaced', async () => {
    const { follow } = await history(
      [`1|${pay}`, '2|', `3|${deliver}`, '4|', `5|${secret}`],
      [`a|${pay}`, 'b|', `c|${deliver} Risk passes then.`, 'd|', `e|${secret}`],
    )
    expect(await follow(0, '1')).toBe(pay)
    expect(await follow(0, '3')).toBe(`${deliver} Risk passes then.`)
    expect(await follow(0, '5')).toBe(secret)
    for (const blank of ['2', '4']) expect(await follow(0, blank)).toBe('')
  })

  it('knows it when it is moved and reworded in one version', async () => {
    const reworded = pay.replace('thirty', 'sixty')
    const { follow } = await history(
      [`1|${pay}`, `2|${deliver}`, `3|${secret}`],
      [`2|${deliver}`, `3|${secret}`, `9|${reworded}`],
    )
    expect(await follow(0, '1')).toBe(reworded)
  })

  it('says when it was removed or added', async () => {
    const { follow } = await history(
      [`1|${pay}`, `2|${deliver}`],
      [`1|${pay}`],
      [`1|${pay}`, `3|${secret}`],
    )
    expect(await follow(0, '2')).toEqual({ removedIn: 1 })
    expect(await follow(2, '3', 0)).toEqual({ addedIn: 2 })
  })

  it('knows it again when it comes back', async () => {
    const first = [`1|${pay}`, `2|${deliver}`]
    const { follow, tracker, ids, save } = await history(first, [`1|${pay}`])
    const restored = await tracker.restoreVersion({
      documentId,
      targetVersionId: ids[0]!,
      reason: null,
    })
    ids.push(restored.meta.versionId)
    expect(await follow(0, '2')).toBe(deliver)
    // Pasted back from an old copy.
    await save([`1|${pay}`])
    await save([`7|${deliver}`, `1|${pay}`])
    expect(await follow(0, '2')).toBe(deliver)
    expect(await follow(4, '7', 0)).toBe(deliver)
  })

  it('stays with the main part when Word splits and joins', async () => {
    const extra = 'Time is short.'
    const { follow } = await history(
      [`1|${pay} ${extra}`, `2|${secret}`],
      // The second part keeps the id, and the first has a new one.
      [`8|${pay}`, `1|${extra}`, `2|${secret}`],
      // Joined again, the id of the second is left.
      [`1|${pay} ${extra}`, `2|${secret}`],
    )
    expect(await follow(0, '1', 1)).toBe(pay)
    expect(await follow(1, '8', 2)).toBe(`${pay} ${extra}`)
    expect(await follow(1, '1', 2)).toEqual({ removedIn: 2 })
  })

  it('stays with the id when the wording is all new', async () => {
    const { follow } = await history(
      [`1|${pay}`, `2|${deliver}`],
      ['1|Notices go by post.', `2|${deliver}`],
    )
    expect(await follow(0, '1')).toBe('Notices go by post.')
  })

  it('does not take an id that now belongs to another clause', async () => {
    const { follow } = await history(
      [`1|${pay}`, `2|${deliver}`],
      [`2|${pay}`, `1|${deliver}`],
    )
    expect(await follow(0, '1')).toBe(pay)
    expect(await follow(0, '2')).toBe(deliver)
  })

  it('says it is not sure rather than guess', async () => {
    // Moved and reworded so much that it may be another clause.
    const moved = 'The buyer must pay all interest within sixty days.'
    const { follow } = await history(
      [`1|${pay}`, `2|${deliver}`, `3|${secret}`],
      [`2|${deliver}`, `3|${secret}`, `9|${moved}`],
      [`2|${deliver}`, `3|${secret}`, `9|${moved} Interest runs after that.`],
    )
    const maybe = [`${moved} Interest runs after that.`]
    expect(await follow(0, '1')).toEqual({ maybe })
    expect(await follow(2, '9', 0)).toEqual({ maybe: [pay] })
  })

  it('gives the same identities when later versions are saved', async () => {
    const { tracker, ids, save } = await history(
      [`1|${pay}`],
      [`1|${pay}`, `2|${deliver}`],
    )
    const before = await tracker.traceParagraphs(documentId, ids[1])
    await save([`2|${deliver}`])
    expect(await tracker.traceParagraphs(documentId, ids[1])).toEqual(before)
    const identities = before.paragraphs.map(({ identity }) => identity)
    expect(new Set(identities).size).toBe(2)
  })

  it('refuses a paragraph that is not there', async () => {
    const { follow } = await history([`1|${pay}`])
    await expect(follow(0, 'none')).rejects.toMatchObject({
      code: 'unresolvable_identity',
    })
  })

  it('works on Word files', async () => {
    const tracker = createHistoryTracker(createInMemoryVersionStore(), {
      format: docxFormat,
    })
    const document = await parseDocx(
      await createSyntheticDocx([{ text: pay }, { text: deliver }]),
    )
    canonicaliseParagraphIdentities(document)
    const first = await serialiseDocx(document)
    const { versionId } = await tracker.saveVersion({
      documentId,
      baseVersionId: null,
      bytes: first,
      reason: null,
    })
    const next = await parseDocx(first)
    const [paragraph] = next.model.stories[0]!.paragraphs
    applyDocumentEdits(next, [
      {
        type: 'replace_run_text',
        runId: paragraph!.runs[0]!.id,
        text: 'Payment is due at once.',
      },
    ])
    await tracker.saveVersion({
      documentId,
      baseVersionId: versionId,
      bytes: await serialiseDocx(next),
      reason: null,
    })
    expect(
      await tracker.followParagraph({
        documentId,
        versionId,
        paragraphId: paragraph!.id,
      }),
    ).toMatchObject({
      status: 'present',
      paragraph: { text: 'Payment is due at once.', firstVersionId: versionId },
    })
  })
})
