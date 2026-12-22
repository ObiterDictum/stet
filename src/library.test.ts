import { afterAll, describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { mkdir, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { describeLibrary, saved, trackerOf } from '../test/library-rules'
import { createMemoryFiles, openLibrary } from './index'
import { createFolderFiles, defaultLibraryFolder } from './node'

const root = mkdtempSync(join(tmpdir(), 'stet-library-'))
afterAll(() => rmSync(root, { recursive: true, force: true }))
let made = 0
const newFolder = () => join(root, String((made += 1)))

describeLibrary('in memory', async () => {
  const files = createMemoryFiles()
  return () => openLibrary(files)
})
describeLibrary('in a folder', async () => {
  const folder = newFolder()
  return () => openLibrary(createFolderFiles(folder))
})

describe('a library in a folder', () => {
  async function withLease() {
    const folder = newFolder()
    const library = await openLibrary(createFolderFiles(folder))
    await saved(library, 'lease', 'One', 'Two', 'Three')
    const [name] = await readdir(join(folder, 'documents'))
    return { library, folder, home: join(folder, 'documents', name!) }
  }

  it('lets only one of several programs save next', async () => {
    const { library, folder } = await withLease()
    const base = (await library.store.loadVersion('lease')).meta.versionId
    const script = `
      import { openLibrary } from ${JSON.stringify(import.meta.resolve('./index.ts'))}
      import { createFolderFiles } from ${JSON.stringify(import.meta.resolve('./node/index.ts'))}
      const { store } = await openLibrary(createFolderFiles(${JSON.stringify(folder)}))
      const input = { documentId: 'lease', baseVersionId: ${JSON.stringify(base)}, reason: null }
      const bytes = new TextEncoder().encode(String(process.pid))
      await store.saveVersion({ ...input, bytes }).then(
        () => console.log('saved'),
        (error) => console.log(error.code),
      )`
    const outcomes = await Promise.all(
      Array.from({ length: 4 }, async () => {
        const child = Bun.spawn([process.execPath, '-e', script])
        return (await new Response(child.stdout).text()).trim()
      }),
    )
    expect(outcomes.sort()).toEqual([
      'saved',
      'stale_base_version',
      'stale_base_version',
      'stale_base_version',
    ])
    expect((await trackerOf(library).listHistory('lease')).isValid).toBe(true)
  })

  it('leaves nothing half written behind, and nothing for others', async () => {
    const { library, folder, home } = await withLease()
    await library.removeDocument('gone')
    await saved(library, 'gone', 'One')
    await library.removeDocument('gone')
    const names = await readdir(folder, { recursive: true })
    expect(names.filter((name) => name.endsWith('.part'))).toEqual([])
    expect(await readdir(join(folder, 'removed'))).toEqual([])
    if (process.platform === 'win32') return
    expect((await stat(home)).mode & 0o077).toBe(0)
    expect((await stat(join(home, 'versions/1.json'))).mode & 0o077).toBe(0)
  })

  it('says which documents are damaged, and opens the others', async () => {
    const { library, home } = await withLease()
    await saved(library, 'will', 'One')
    await rm(join(home, 'versions/2.json'))
    const { documents, unreadable } = await library.listDocuments()
    expect(documents.map(({ documentId }) => documentId)).toEqual(['will'])
    expect(unreadable).toHaveLength(1)
    await expect(library.store.listVersions('lease')).rejects.toMatchObject({
      code: 'integrity_mismatch',
    })
  })

  it('refuses a record or a document that was altered', async () => {
    const { library, home } = await withLease()
    await writeFile(join(home, 'versions/3.json'), '{"versionId"')
    await expect(library.store.loadVersion('lease')).rejects.toMatchObject({
      code: 'integrity_mismatch',
    })
    const other = await withLease()
    for (const name of await readdir(join(other.home, 'content'))) {
      await writeFile(join(other.home, 'content', name), 'Altered')
    }
    await expect(
      trackerOf(other.library).loadVerifiedVersion('lease'),
    ).rejects.toMatchObject({ code: 'integrity_mismatch' })
  })

  it('clears what was never finished', async () => {
    const { library, home } = await withLease()
    // The first version is what makes it a document.
    await rm(join(home, 'versions/1.json'))
    await mkdir(join(home, 'milestones'), { recursive: true })
    await expect(library.store.listVersions('lease')).rejects.toMatchObject({
      code: 'document_not_found',
    })
    await saved(library, 'lease', 'Again')
    expect(await library.store.listVersions('lease')).toHaveLength(1)
  })

  it('is where the user says it is', () => {
    const before = process.env.STET_LIBRARY
    process.env.STET_LIBRARY = '/somewhere/else'
    expect(defaultLibraryFolder()).toBe('/somewhere/else')
    if (before === undefined) delete process.env.STET_LIBRARY
    else process.env.STET_LIBRARY = before
  })

  it('refuses a library from a later version', async () => {
    const files = createMemoryFiles()
    await files.create(
      'library.json',
      new TextEncoder().encode('{"format":"stet-library","formatVersion":3}'),
    )
    await expect(openLibrary(files)).rejects.toMatchObject({
      code: 'newer_library',
    })
  })
})

describe('whoever uses a library', () => {
  it('is the author of what they save, under whatever name', async () => {
    const library = await openLibrary(createMemoryFiles())
    expect(await library.currentPerson()).toBeNull()
    const save = async (documentId: string, authorName?: string) =>
      library.store.saveVersion({
        documentId,
        baseVersionId: null,
        bytes: new Uint8Array([1]),
        reason: null,
        ...(authorName === undefined ? {} : { authorName }),
      })
    expect((await save('a')).authorName).toBe('Local user')
    const person = await library.setPersonName(' A. Smith ')
    expect(person.name).toBe('A. Smith')
    expect(await save('b')).toMatchObject({
      authorId: person.id,
      authorName: 'A. Smith',
    })
    const renamed = await library.setPersonName('A. Jones')
    expect(renamed.id).toBe(person.id)
    expect((await save('c', 'Someone else')).authorId).not.toBe(person.id)
    await expect(library.setPersonName('  ')).rejects.toThrow()
  })
})
