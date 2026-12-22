import { describe, expect, it } from 'bun:test'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import JSZip from 'jszip'

import { corpusDocument } from '../test/corpus'
import { docxFormat } from './formats/docx'
import { markdownFormat } from './formats/markdown'
import {
  collectHistory,
  compareHistoryCopies,
  createHistoryTracker,
  createInMemoryDraftStore,
  createInMemoryMilestoneStore,
  createInMemoryVersionStore,
  openHistoryStores,
  readHistoryFile,
  writeHistoryFile,
  type DocumentHistory,
} from './index'

const text = (value: string) => new TextEncoder().encode(value)
/** Loose, so that tests can spoil it. */
type Manifest = Record<string, unknown> & {
  versions: Record<string, unknown>[]
  milestones: (Record<string, unknown> & { receipt: Record<string, unknown> })[]
}
const NOW = '2026-03-02T09:00:00.000Z'

async function lease(): Promise<DocumentHistory> {
  const stores = {
    store: createInMemoryVersionStore({ now: () => NOW }),
    milestones: createInMemoryMilestoneStore(),
    drafts: createInMemoryDraftStore(),
  }
  const tracker = createHistoryTracker(stores.store, {
    ...stores,
    format: markdownFormat,
    now: () => NOW,
    nextMilestoneId: () => 'sent',
  })
  const documentId = 'lease'
  const one = await tracker.saveVersion({
    documentId,
    baseVersionId: null,
    bytes: text('# Lease\n\nRent is 100.\n\nTerm is one year.\n'),
    reason: 'First draft',
    authorName: 'A. Smith',
  })
  await tracker.saveVersion({
    documentId,
    baseVersionId: one.versionId,
    bytes: text('# Lease\n\nRent is 120.\n\nTerm is one year.\n'),
    reason: null,
    authorName: 'Zoë Łukasz',
  })
  await tracker.addMilestone({ documentId, label: 'Sent' })
  await tracker.restoreVersion({
    documentId,
    targetVersionId: one.versionId,
    reason: 'Back to 100',
  })
  return collectHistory(stores, {
    documentId,
    title: 'Lease of Unit 4',
    fileExtension: 'md',
  })
}

async function trackerFor(history: DocumentHistory) {
  const stores = await openHistoryStores(history)
  const tracker = createHistoryTracker(stores.store, {
    ...stores,
    format: markdownFormat,
  })
  return { stores, tracker }
}

async function edited(
  bytes: Uint8Array,
  edit: (zip: JSZip, manifest: Manifest) => void,
): Promise<Uint8Array> {
  const zip = await JSZip.loadAsync(bytes)
  const manifest = JSON.parse(await zip.file('history.json')!.async('string'))
  zip.file('history.json', '')
  edit(zip, manifest)
  zip.file('history.json', JSON.stringify(manifest))
  return zip.generateAsync({ type: 'uint8array' })
}

describe('history files', () => {
  it('gives back everything that was recorded', async () => {
    const history = await lease()
    const bytes = await writeHistoryFile(history)
    expect(await readHistoryFile(bytes)).toEqual(history)
    expect(await writeHistoryFile(await readHistoryFile(bytes))).toEqual(bytes)
  })

  it('holds Word documents byte for byte', async () => {
    const store = createInMemoryVersionStore()
    const word = await corpusDocument('comments-and-replies')
    await store.saveVersion({
      documentId: 'd',
      baseVersionId: null,
      bytes: word,
      reason: null,
    })
    const file = await writeHistoryFile(
      await collectHistory(
        { store },
        { documentId: 'd', title: '', fileExtension: 'docx' },
      ),
    )
    const zip = await JSZip.loadAsync(file)
    expect(await zip.file('versions/1.docx')!.async('uint8array')).toEqual(word)
    const stores = await openHistoryStores(await readHistoryFile(file))
    const tracker = createHistoryTracker(stores.store, { format: docxFormat })
    expect((await tracker.blameVersion('d')).paragraphs.length).toBeGreaterThan(
      0,
    )
  })

  it('can be read and checked from its description alone', async () => {
    // Uses nothing from Stet, only docs/history-file.md.
    const zip = await JSZip.loadAsync(await writeHistoryFile(await lease()))
    const manifest = JSON.parse(await zip.file('history.json')!.async('string'))
    const sha256 = (value: string | Uint8Array) =>
      createHash('sha256').update(value).digest('hex')
    const canonical = (value: unknown): string =>
      value === null || typeof value !== 'object'
        ? JSON.stringify(value)
        : Array.isArray(value)
          ? `[${value.map(canonical).join(',')}]`
          : `{${Object.keys(value)
              .sort()
              .map(
                (key) =>
                  `${JSON.stringify(key)}:${canonical((value as Record<string, unknown>)[key])}`,
              )
              .join(',')}}`
    let digest = 'document-history-v1'
    for (const [index, version] of manifest.versions.entries()) {
      const name = `versions/${index + 1}.${manifest.document.fileExtension}`
      const content = await zip.file(name)!.async('uint8array')
      expect(sha256(content)).toBe(version.contentHash)
      digest = sha256(`${digest}\n${canonical(version)}`)
    }
    expect(digest).toBe(manifest.historyDigest)
  })

  it('explains itself to someone without Stet', async () => {
    const history = await lease()
    const zip = await JSZip.loadAsync(await writeHistoryFile(history))
    const readme = await zip.file('README.txt')!.async('string')
    expect(readme).toStartWith('Lease of Unit 4\r\n')
    expect(readme).toContain('versions/2.md')
    expect(readme).toContain(`Saved by Zoë Łukasz on ${NOW}`)
    expect(readme).toContain('Marked "Sent"')
  })

  it('still opens files made by the first release', async () => {
    const history = await readHistoryFile(
      new Uint8Array(
        await readFile(
          new URL('../test/history-file/version-1.stet', import.meta.url),
        ),
      ),
    )
    expect(history.title).toBe('Lease of Unit 4')
    expect(history.versions).toHaveLength(3)
    expect(history.milestones.map(({ label }) => label)).toEqual(['Sent'])
  })

  it('can be carried on from', async () => {
    const history = await lease()
    const { stores, tracker } = await trackerFor(history)
    const saved = await tracker.saveVersion({
      documentId: 'lease',
      baseVersionId: history.versions.at(-1)!.meta.versionId,
      bytes: text('# Lease\n\nRent is 90.\n'),
      reason: null,
    })
    await tracker.addMilestone({ documentId: 'lease', label: 'Agreed' })
    const next = await readHistoryFile(
      await writeHistoryFile(await collectHistory(stores, history)),
    )
    expect(next.versions.at(-1)!.meta).toEqual(saved)
    expect(next.milestones).toHaveLength(2)
    expect((await tracker.listHistory('lease')).isValid).toBe(true)
  })

  it('does not repeat milestone ids after a restart', async () => {
    const start = await lease()
    const ids = []
    for (const label of ['One', 'Two']) {
      const { tracker } = await trackerFor(start)
      ids.push((await tracker.addMilestone({ documentId: 'lease', label })).id)
    }
    expect(new Set(ids).size).toBe(2)
  })

  it('accepts milestones that share an id, as older histories have', async () => {
    const history = await lease()
    const { stores, tracker } = await trackerFor(history)
    const again = await tracker.addMilestone({
      documentId: 'lease',
      label: 'Again',
    })
    const next = await collectHistory(stores, history)
    const milestones = [history.milestones[0]!, { ...again, id: 'sent' }]
    const file = await writeHistoryFile({ ...next, milestones })
    expect((await readHistoryFile(file)).milestones).toEqual(milestones)
  })

  it('remembers what a separate draft came from', async () => {
    const { stores, tracker } = await trackerFor(await lease())
    const { draft } = await tracker.startDraft({
      documentId: 'lease',
      draftId: 'lease-draft',
      reason: null,
    })
    const file = await writeHistoryFile(
      await collectHistory(stores, {
        documentId: 'lease-draft',
        title: 'Lease (draft)',
        fileExtension: 'md',
      }),
    )
    const opened = await trackerFor(await readHistoryFile(file))
    expect(await opened.tracker.draftOf('lease-draft')).toEqual(draft)
  })

  describe('refuses', () => {
    const refused = async (file: Promise<Uint8Array>, code: string) => {
      await expect(file.then((bytes) => readHistoryFile(bytes)))
        .rejects //
        .toMatchObject({ name: 'TrackerRefusalError', code })
    }
    const file = async () => writeHistoryFile(await lease())

    it('something else, or part of a file', async () => {
      await refused(Promise.resolve(text('hello')), 'invalid_history_file')
      await refused(
        file().then((bytes) => bytes.slice(0, bytes.length / 2)),
        'invalid_history_file',
      )
      await refused(
        new JSZip().file('a.txt', 'a').generateAsync({ type: 'uint8array' }),
        'invalid_history_file',
      )
    })

    it('a version that was altered or removed', async () => {
      const bytes = await file()
      await refused(
        edited(bytes, (zip) => void zip.file('versions/1.md', 'Rent is 1.')),
        'integrity_mismatch',
      )
      await refused(
        edited(bytes, (zip) => void zip.remove('versions/2.md')),
        'invalid_history_file',
      )
    })

    it('a record that was altered', async () => {
      const bytes = await file()
      await refused(
        edited(bytes, (_, record) => {
          record.versions[2]!.authorName = 'Someone else'
        }),
        'history_rewritten',
      )
      await refused(
        edited(bytes, (_, record) => {
          record.milestones[0]!.receipt.historyDigest = 'a'.repeat(64)
        }),
        'history_rewritten',
      )
      await refused(
        edited(bytes, (_, record) => {
          record.milestones[0]!.documentId = 'another'
        }),
        'invalid_history_file',
      )
      await refused(
        edited(bytes, (_, record) => record.versions.reverse()),
        'invalid_history_file',
      )
      await refused(
        edited(bytes, (_, record) => {
          record.approvedBy = 'nobody'
        }),
        'invalid_history_file',
      )
    })

    it('a file from a later version of the format', async () => {
      await refused(
        edited(await file(), (_, record) => {
          record.formatVersion = 2
          record.somethingNew = true
        }),
        'newer_history_file',
      )
    })

    it('a second file with the same name', async () => {
      const zip = await JSZip.loadAsync(await file())
      zip.file('versions/9.md', 'Rent is 1.')
      const bytes = await zip.generateAsync({ type: 'uint8array' })
      const from = Buffer.from('versions/9.md')
      const at = Buffer.from(bytes)
      for (let i = at.indexOf(from); i >= 0; i = at.indexOf(from, i + 1)) {
        at.write('versions/1.md', i)
      }
      await refused(Promise.resolve(new Uint8Array(at)), 'invalid_history_file')
    })

    it('more than it was allowed to unpack', async () => {
      const history = await lease()
      const options = { maxBytes: 200 }
      await expect(
        readHistoryFile(await writeHistoryFile(history), options),
      ).rejects.toMatchObject({ code: 'invalid_history_file' })
      await expect(writeHistoryFile(history, options)).rejects.toMatchObject({
        code: 'invalid_history_file',
      })
    })

    it('to write a history that does not check out', async () => {
      const history = await lease()
      const [first, ...rest] = history.versions
      await expect(
        writeHistoryFile({
          ...history,
          versions: [{ meta: first!.meta, bytes: text('x') }, ...rest],
        }),
      ).rejects.toMatchObject({ code: 'integrity_mismatch' })
      await expect(
        writeHistoryFile({ ...history, versions: [] }),
      ).rejects.toMatchObject({ code: 'invalid_history_file' })
    })
  })
})

describe('two copies of a history', () => {
  async function carriedOn(history: DocumentHistory, content: string) {
    const { stores, tracker } = await trackerFor(history)
    await tracker.saveVersion({
      documentId: 'lease',
      baseVersionId: history.versions.at(-1)!.meta.versionId,
      bytes: text(content),
      reason: null,
    })
    return { stores, tracker, history: await collectHistory(stores, history) }
  }

  it('are told apart by what each has that the other lacks', async () => {
    const start = await lease()
    const mine = (await carriedOn(start, 'Mine\n')).history
    const theirs = (await carriedOn(start, 'Theirs\n')).history
    const commonVersionId = start.versions.at(-1)!.meta.versionId
    expect(await compareHistoryCopies(start, start)).toMatchObject({
      relation: 'same',
    })
    expect(await compareHistoryCopies(start, theirs)).toMatchObject({
      relation: 'ahead',
      commonVersionId,
    })
    expect(await compareHistoryCopies(mine, start)).toMatchObject({
      relation: 'behind',
    })
    expect(await compareHistoryCopies(mine, theirs)).toMatchObject({
      relation: 'diverged',
      commonVersionId,
    })
    expect(
      await compareHistoryCopies(start, { ...start, documentId: 'other' }),
    ).toMatchObject({ relation: 'unrelated' })
  })

  it('are not taken for the same because ids agree', async () => {
    const start = await lease()
    const [first, second, third] = start.versions
    expect(
      await compareHistoryCopies(start, {
        ...start,
        versions: [
          first!,
          { ...second!, meta: { ...second!.meta, authorName: 'Other' } },
          third!,
        ],
      }),
    ).toMatchObject({
      relation: 'diverged',
      commonVersionId: first!.meta.versionId,
    })
  })

  it('show milestones only the other has', async () => {
    const start = await lease()
    const { stores, tracker } = await trackerFor(start)
    const agreed = await tracker.addMilestone({
      documentId: 'lease',
      label: 'Agreed',
    })
    expect(
      await compareHistoryCopies(start, await collectHistory(stores, start)),
    ).toMatchObject({ relation: 'same', newMilestones: [agreed] })
  })

  it('can be combined from the last version they share', async () => {
    const store = createInMemoryVersionStore()
    const base = await corpusDocument('numbered-clauses-defined-terms')
    await store.saveVersion({
      documentId: 'lease',
      baseVersionId: null,
      bytes: base,
      reason: null,
    })
    const start = await collectHistory(
      { store },
      { documentId: 'lease', title: '', fileExtension: 'docx' },
    )
    const changed = async (from: RegExp, to: string) => {
      const zip = await JSZip.loadAsync(base)
      const xml = await zip.file('word/document.xml')!.async('string')
      const next = xml.replace(from, to)
      expect(next).not.toBe(xml)
      zip.file('word/document.xml', next)
      return zip.generateAsync({ type: 'uint8array' })
    }
    const copies = []
    for (const bytes of [
      await changed(/(<w:t[^>]*>)/, '$1Mine '),
      await changed(/(<\/w:t>)(?![\s\S]*<\/w:t>)/, ' theirs$1'),
    ]) {
      const stores = await openHistoryStores(start)
      const tracker = createHistoryTracker(stores.store, { format: docxFormat })
      await tracker.saveVersion({
        documentId: 'lease',
        baseVersionId: start.versions[0]!.meta.versionId,
        bytes,
        reason: null,
      })
      copies.push({ tracker, history: await collectHistory(stores, start) })
    }
    const [mine, theirs] = copies
    const { commonVersionId } = await compareHistoryCopies(
      mine!.history,
      theirs!.history,
    )
    const combined = await mine!.tracker.combineDraft({
      documentId: 'lease',
      baseVersionId: commonVersionId!,
      bytes: theirs!.history.versions.at(-1)!.bytes,
    })
    expect(combined.undecided).toBe(0)
    const read = await docxFormat.read(combined.bytes!)
    const words = read.stories
      .flatMap(({ paragraphs }) => paragraphs.map((p) => p.text))
      .join('\n')
    expect(words).toContain('Mine ')
    expect(words).toContain(' theirs')
  })
})
