import { afterAll, describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { describeLibrary, saved, trackerOf } from '../test/library-rules'
import {
  collectHistory,
  createMemoryFiles,
  createRecoveryCode,
  isWellFormedRecoveryCode,
  openLibrary,
  type ComputerKeys,
  type LibraryFiles,
} from './index'
import { createFolderFiles } from './node'

const root = mkdtempSync(join(tmpdir(), 'stet-encryption-'))
afterAll(() => rmSync(root, { recursive: true, force: true }))
let made = 0
const newFolder = () => join(root, String((made += 1)))

function createMemoryKeys(): ComputerKeys & {
  readonly kept: Map<string, Uint8Array>
} {
  const kept = new Map<string, Uint8Array>()
  return {
    kept,
    read: async (id) => kept.get(id) ?? null,
    keep: async (id, key) => void kept.set(id, key),
    forget: async (id) => void kept.delete(id),
  }
}

describeLibrary('that is encrypted', async () => {
  const files = createMemoryFiles()
  const computerKeys = createMemoryKeys()
  const open = async () => openLibrary(files, { computerKeys })
  await (await open()).encrypt({ recoveryCode: await createRecoveryCode() })
  return open
})

// Every app has it open from before, and none is told.
describeLibrary('that is encrypted while in use', async () => {
  const files = createMemoryFiles()
  const computerKeys = createMemoryKeys()
  const open = async () => openLibrary(files, { computerKeys })
  const opened = await Promise.all(Array.from({ length: 12 }, open))
  await opened.pop()!.encrypt({ recoveryCode: await createRecoveryCode() })
  return async () => opened.pop() ?? open()
})

/** All that anyone can see of a folder, names included. */
async function everythingIn(folder: string): Promise<string> {
  const seen: string[] = []
  for (const name of await readdir(folder, { recursive: true })) {
    seen.push(name)
    const path = join(folder, name)
    if ((await stat(path)).isFile()) seen.push(await readFile(path, 'latin1'))
  }
  return seen.join('\n')
}

async function filled(files: LibraryFiles, computerKeys: ComputerKeys | null) {
  const library = await openLibrary(files, { computerKeys })
  await library.setPersonName('Secret Person')
  await saved(library, 'lease', 'Secret one', 'Secret two')
  await library.describeDocument({
    documentId: 'lease',
    title: 'Secret title',
    fileExtension: 'md',
  })
  await trackerOf(library).addMilestone({
    documentId: 'lease',
    label: 'Secret milestone',
  })
  await trackerOf(library).startDraft({
    documentId: 'lease',
    draftId: 'draft',
    reason: 'Secret reason',
  })
  const { meta } = await library.store.loadVersion('lease')
  await library.sent.addSent({
    id: 'sent-1',
    documentId: 'lease',
    versionId: meta.versionId,
    included: 'document',
    versionIds: [meta.versionId],
    recipients: ['Secret client'],
    note: null,
    sentAt: '2026-12-22T10:00:00.000Z',
    authorId: 'local-user',
    authorName: 'Secret Person',
    fileName: 'Secret.md',
    fileHash: 'a'.repeat(64),
    fileId: null,
  })
  // Someone else's, so that their key is known here.
  const other = await openLibrary(createMemoryFiles(), {
    computerKeys: createMemoryKeys(),
  })
  await other.encrypt({ recoveryCode: await createRecoveryCode() })
  await other.setPersonName('Secret Other')
  await other.store.saveVersion({
    documentId: 'theirs',
    baseVersionId: null,
    bytes: new TextEncoder().encode('Secret theirs'),
    reason: null,
  })
  await library.addHistory(
    await collectHistory(other, {
      documentId: 'theirs',
      title: 'Secret theirs',
      fileExtension: 'md',
    }),
  )
  await library.removeDocument('theirs')
  return library
}

describe('encrypting a library', () => {
  it('leaves nothing readable, and loses nothing', async () => {
    const folder = newFolder()
    const files = createFolderFiles(folder)
    const computerKeys = createMemoryKeys()
    const library = await filled(files, computerKeys)
    const before = await everythingIn(folder)
    expect(before).toContain('Secret')
    expect(before).toContain('Secret client')
    expect(before).toContain('Secret Other')
    const { contentHash } = (await library.store.loadVersion('lease')).meta
    expect(before).toContain(contentHash)
    // Left by a program that was stopped while it was writing.
    const [home] = await readdir(join(folder, 'documents'))
    const left = join(folder, 'documents', home!, 'content/x.part')
    await writeFile(left, 'Secret leftover')

    await library.encrypt({ recoveryCode: await createRecoveryCode() })

    const after = await everythingIn(folder)
    expect(after).not.toContain('Secret')
    expect(after).not.toContain(contentHash)
    for (const each of [library, await openLibrary(files, { computerKeys })]) {
      expect(await each.isEncrypted()).toBe(true)
      expect((await each.currentPerson())?.name).toBe('Secret Person')
      const listing = await trackerOf(each).listHistory('lease')
      expect(listing.isValid).toBe(true)
      expect(listing.versions).toHaveLength(2)
      expect(listing.milestones).toHaveLength(1)
      expect(await trackerOf(each).listDrafts('lease')).toHaveLength(1)
      expect((await each.listDocuments()).documents).toHaveLength(2)
      const { bytes } = await each.store.loadVersion('lease')
      expect(new TextDecoder().decode(bytes)).toBe('Secret two')
    }
  })

  it('goes on after being stopped at any point', async () => {
    for (let stopAfter = 0; ; stopAfter += 1) {
      const files = createMemoryFiles()
      const computerKeys = createMemoryKeys()
      await filled(files, computerKeys)
      let left = stopAfter
      const step =
        <A extends unknown[], R>(does: (...input: A) => Promise<R>) =>
        async (...input: A) => {
          if ((left -= 1) < 0) throw new Error('Stopped')
          return does(...input)
        }
      const breaking = await openLibrary(files, { computerKeys })
      const { create, replace, remove } = files
      Object.assign(files, {
        create: step(create),
        replace: step(replace),
        remove: step(remove),
      })
      const wasStopped = await breaking
        .encrypt({ recoveryCode: await createRecoveryCode() })
        .then(
          () => false,
          () => true,
        )
      Object.assign(files, { create, replace, remove })
      const again = await openLibrary(files, { computerKeys })
      expect((await trackerOf(again).listHistory('lease')).isValid).toBe(true)
      expect((await again.listDocuments()).documents).toHaveLength(2)
      expect((await again.store.loadVersion('lease')).bytes).toEqual(
        new TextEncoder().encode('Secret two'),
      )
      if (!wasStopped) {
        expect(stopAfter).toBeGreaterThan(8)
        break
      }
    }
  })

  it('catches what other apps save at the same time', async () => {
    const folder = newFolder()
    const files = createFolderFiles(folder)
    const computerKeys = createMemoryKeys()
    const [one, two] = [
      await filled(files, computerKeys),
      await openLibrary(files, { computerKeys }),
    ]
    let isDone = false
    const saving = (async () => {
      let count = 0
      while (!isDone || count < 5) {
        await saved(two, `other-${String((count += 1))}`, 'Secret save')
      }
      return count
    })()
    await one.encrypt({ recoveryCode: await createRecoveryCode() })
    isDone = true
    const count = await saving
    expect(await everythingIn(folder)).not.toContain('Secret')
    const opened = await openLibrary(files, { computerKeys })
    const { documents, unreadable } = await opened.listDocuments()
    expect(unreadable).toEqual([])
    expect(documents).toHaveLength(2 + count)
    for (const { documentId } of documents) {
      await opened.store.loadVersion(documentId)
    }
  })

  it('happens once', async () => {
    const files = createMemoryFiles()
    const computerKeys = createMemoryKeys()
    const [one, two] = [
      await openLibrary(files, { computerKeys }),
      await openLibrary(files, { computerKeys }),
    ]
    const results = await Promise.allSettled([
      one.encrypt({ recoveryCode: await createRecoveryCode() }),
      two.encrypt({ recoveryCode: await createRecoveryCode() }),
    ])
    expect(results.map(({ status }) => status).sort()).toEqual([
      'fulfilled',
      'rejected',
    ])
    expect(computerKeys.kept.size).toBe(1)
    await saved(one, 'lease', 'One')
    expect((await two.store.loadVersion('lease')).meta.reason).toBe('One')
  })

  it('changes nothing if the key cannot be kept', async () => {
    const files = createMemoryFiles()
    const library = await filled(files, {
      ...createMemoryKeys(),
      read: async () => null,
    })
    const recoveryCode = await createRecoveryCode()
    await expect(library.encrypt({ recoveryCode })).rejects.toThrow('keep')
    await expect(library.encrypt({ recoveryCode: 'x' })).rejects.toMatchObject({
      code: 'wrong_recovery_code',
    })
    expect(await library.isEncrypted()).toBe(false)
    expect(await library.keyFor('drafts')).toBeNull()
    await openLibrary(files)
  })
})

describe('getting back in', () => {
  async function encrypted() {
    const files = createMemoryFiles()
    const computerKeys = createMemoryKeys()
    const library = await filled(files, computerKeys)
    const recoveryCode = await createRecoveryCode()
    await library.encrypt({ recoveryCode })
    return { files, library, recoveryCode }
  }

  it('takes the recovery code on another computer, once', async () => {
    const { files, recoveryCode } = await encrypted()
    const computerKeys = createMemoryKeys()
    await expect(openLibrary(files, { computerKeys })).rejects.toMatchObject({
      code: 'library_locked',
    })
    await expect(
      openLibrary(files, {
        computerKeys,
        recoveryCode: await createRecoveryCode(),
      }),
    ).rejects.toMatchObject({ code: 'wrong_recovery_code' })
    const typed = recoveryCode.toLowerCase().replaceAll('-', ' ')
    await openLibrary(files, { computerKeys, recoveryCode: typed })
    const opened = await openLibrary(files, { computerKeys })
    expect((await opened.currentPerson())?.name).toBe('Secret Person')
  })

  it('takes it every time where no key can be kept', async () => {
    const { files, recoveryCode } = await encrypted()
    await openLibrary(files, { recoveryCode })
    await expect(openLibrary(files)).rejects.toMatchObject({
      code: 'library_locked',
    })
  })

  it('lets a new code take the place of the old one', async () => {
    const { files, library, recoveryCode } = await encrypted()
    const next = await createRecoveryCode()
    expect(await library.checkRecoveryCode(recoveryCode)).toBe(true)
    await library.replaceRecoveryCode(next)
    expect(await library.checkRecoveryCode(recoveryCode)).toBe(false)
    await openLibrary(files, { recoveryCode: next })
  })

  it('keeps ways in that it does not know', async () => {
    const { files, library } = await encrypted()
    const read = async () =>
      JSON.parse(
        new TextDecoder().decode((await files.read('encryption.json'))!),
      ) as { waysIn: unknown[] }
    const record = await read()
    const other = { kind: 'firm', createdAt: '', key: 'x', about: 'later' }
    record.waysIn.push(other)
    await files.replace(
      'encryption.json',
      new TextEncoder().encode(JSON.stringify(record)),
    )
    await library.replaceRecoveryCode(await createRecoveryCode())
    expect((await read()).waysIn).toContainEqual(other)
  })

  it('gives apps the same key each time, and another for each purpose', async () => {
    const { files, library, recoveryCode } = await encrypted()
    const again = await openLibrary(files, { recoveryCode })
    const key = await library.keyFor('drafts')
    expect(key).toHaveLength(32)
    expect(await again.keyFor('drafts')).toEqual(key)
    expect(await library.keyFor('other')).not.toEqual(key)
  })
})

describe('an encrypted library that was tampered with', () => {
  async function inFolder() {
    const folder = newFolder()
    const files = createFolderFiles(folder)
    const computerKeys = createMemoryKeys()
    const library = await openLibrary(files, { computerKeys })
    await library.encrypt({ recoveryCode: await createRecoveryCode() })
    await saved(library, 'lease', 'One', 'Two')
    const [name] = await readdir(join(folder, 'documents'))
    const versions = join(folder, 'documents', name!, 'versions')
    return { folder, files, library, computerKeys, versions }
  }

  it('refuses a record that was put in another place', async () => {
    const { library, versions } = await inFolder()
    await writeFile(
      join(versions, '2.json'),
      await readFile(join(versions, '1.json')),
    )
    await expect(library.store.loadVersion('lease')).rejects.toMatchObject({
      code: 'integrity_mismatch',
    })
  })

  it('refuses a record that is not encrypted', async () => {
    const { library, versions } = await inFolder()
    const { meta } = await library.store.loadVersion('lease')
    await writeFile(join(versions, '2.json'), JSON.stringify(meta))
    await expect(library.store.loadVersion('lease')).rejects.toMatchObject({
      code: 'integrity_mismatch',
    })
  })

  it('does not pass for a new one without its keys', async () => {
    const { folder, files, computerKeys } = await inFolder()
    await rm(join(folder, 'encryption.json'))
    await expect(openLibrary(files, { computerKeys })).rejects.toMatchObject({
      code: 'integrity_mismatch',
    })
  })
})

describe('a recovery code', () => {
  it('is told from one that was mistyped', async () => {
    const code = await createRecoveryCode()
    expect(code).toMatch(/^([0-9A-HJKMNP-TV-Z]{4}-){6}[0-9A-HJKMNP-TV-Z]{4}$/)
    expect(await isWellFormedRecoveryCode(code)).toBe(true)
    const read = code.replaceAll('0', 'o').replaceAll('1', 'l')
    expect(await isWellFormedRecoveryCode(` ${read} `)).toBe(true)
    expect(await isWellFormedRecoveryCode(code.slice(1))).toBe(false)
    expect(await isWellFormedRecoveryCode('')).toBe(false)
    let caught = 0
    for (const letter of '23456789ABCDEFGHJKMN') {
      if (letter === code[0]) continue
      if (!(await isWellFormedRecoveryCode(letter + code.slice(1)))) caught += 1
    }
    expect(caught).toBeGreaterThan(16)
  })
})
