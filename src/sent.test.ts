import { describe, expect, it } from 'bun:test'

import { saved } from '../test/library-rules'
import {
  collectHistory,
  createMemoryFiles,
  openLibrary,
  readHistoryFile,
  writeHistoryFile,
  type SentRecord,
} from './index'

async function sentLease() {
  const files = createMemoryFiles()
  const library = await openLibrary(files)
  const [first, second] = await saved(library, 'lease', 'One', 'Two')
  const record: SentRecord = {
    id: 'sent-1',
    documentId: 'lease',
    versionId: second!,
    included: 'full-history',
    versionIds: [first!, second!],
    recipients: ['The other side'],
    note: 'Their last offer',
    sentAt: '2026-12-22T10:00:00.000Z',
    authorId: 'local-user',
    authorName: 'A. Smith',
    fileName: 'Lease.docx',
    fileHash: 'a'.repeat(64),
    fileId: 'file-1',
  }
  await library.sent.addSent(record)
  return { files, library, record }
}

describe('records of sending', () => {
  it('are kept with the document, and found by the file', async () => {
    const { library, record } = await sentLease()
    const earlier = {
      ...record,
      id: 'sent-0',
      sentAt: '2026-12-21T10:00:00.000Z',
      fileHash: 'b'.repeat(64),
      fileId: null,
    }
    await library.sent.addSent(earlier)
    await library.sent.addSent(record)
    expect(await library.sent.listSent('lease')).toEqual([earlier, record])
    expect(await library.sent.findSent({ fileId: 'file-1' })).toEqual([record])
    expect(await library.sent.findSent({ fileHash: earlier.fileHash })).toEqual(
      [earlier],
    )
    expect(await library.sent.findSent({})).toEqual([])
    await library.removeDocument('lease')
    expect(await library.sent.findSent({ fileId: 'file-1' })).toEqual([])
  })

  it('never get into a history or its file', async () => {
    const { library } = await sentLease()
    const history = await collectHistory(library, {
      documentId: 'lease',
      title: 'Lease',
      fileExtension: 'md',
    })
    const file = await writeHistoryFile(history)
    const all = JSON.stringify([history, await readHistoryFile(file)])
    expect(all).not.toMatch(/other side|last offer|file-1/)
    const other = await openLibrary(createMemoryFiles())
    await other.addHistory(await readHistoryFile(file))
    expect(await other.sent.listSent('lease')).toEqual([])
  })

  it('name versions that the document has', async () => {
    const { library, record } = await sentLease()
    await expect(
      library.sent.addSent({
        ...record,
        id: 'sent-2',
        versionId: 'other',
        versionIds: ['other'],
      }),
    ).rejects.toMatchObject({ code: 'version_not_found' })
    await expect(
      library.sent.addSent({ ...record, id: 'sent-2', versionId: 'other' }),
    ).rejects.toThrow()
  })

  it('tell an older Stet that it is too old', async () => {
    const { files } = await sentLease()
    const about = new TextDecoder().decode((await files.read('library.json'))!)
    expect(JSON.parse(about)).toMatchObject({ formatVersion: 3 })
    // And the library still opens here.
    await openLibrary(files)
  })
})
