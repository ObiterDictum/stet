import { afterAll, describe, expect, it } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { readdir, readFile, rename, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { saved, trackerOf } from '../test/library-rules'
import {
  collectHistory,
  createMemoryFiles,
  createRecoveryCode,
  findBackups,
  openLibrary,
  restoreBackup,
  type BackupPlaces,
  type ComputerKeys,
  type LibraryFiles,
  type OwnLibrary,
  type SentRecord,
} from './index'
import { createBackupPlaces, createFolderFiles } from './node'

const root = mkdtempSync(join(tmpdir(), 'stet-backup-'))
afterAll(() => rmSync(root, { recursive: true, force: true }))
let made = 0
function newFolder() {
  const folder = join(root, String((made += 1)))
  mkdirSync(folder)
  return folder
}

function createMemoryKeys(): ComputerKeys {
  const kept = new Map<string, Uint8Array>()
  return {
    read: async (id) => kept.get(id) ?? null,
    keep: async (id, key) => void kept.set(id, key),
    forget: async (id) => void kept.delete(id),
  }
}

/** One place, whose files can be made to fail. */
function createMemoryPlaces() {
  const kept = new Map<string, LibraryFiles>()
  const places: BackupPlaces = {
    check: async () => undefined,
    list: async () => [...kept.keys()],
    open(_, name) {
      const files = kept.get(name) ?? createMemoryFiles()
      kept.set(name, files)
      return files
    },
  }
  return { places, kept }
}

const text = (value: string) => new TextEncoder().encode(value)
const about = (documentId: string, title: string) => ({
  documentId,
  title,
  fileExtension: 'md',
})

async function setUp(
  options: { places?: BackupPlaces; clock?: { now: string } } = {},
) {
  const libraryFolder = newFolder()
  const folder = newFolder()
  // Done many times over with places of its own, which is slow on some disks.
  const files = options.places
    ? createMemoryFiles()
    : createFolderFiles(libraryFolder)
  const backupPlaces = options.places ?? createBackupPlaces(libraryFolder)
  const computerKeys = createMemoryKeys()
  const { clock } = options
  const open = async () =>
    openLibrary(files, {
      computerKeys,
      backupPlaces,
      ...(clock ? { now: () => clock.now } : {}),
    })
  const library = await open()
  const recoveryCode = await createRecoveryCode()
  await library.encrypt({ recoveryCode })
  await library.setPersonName('A. Smith')
  await saved(library, 'lease', 'Secret one', 'Secret two')
  await library.describeDocument(about('lease', 'Secret lease'))
  await trackerOf(library).addMilestone({ documentId: 'lease', label: 'Sent' })
  await saved(library, 'will', 'Secret will')
  await library.describeDocument(about('will', 'Secret will'))
  return {
    library,
    libraryFolder,
    folder,
    files,
    places: backupPlaces,
    recoveryCode,
    open,
  }
}

async function restore(
  { places, folder, recoveryCode }: Awaited<ReturnType<typeof setUp>>,
  to?: OwnLibrary,
) {
  const library =
    to ??
    (await openLibrary(createMemoryFiles(), {
      computerKeys: createMemoryKeys(),
    }))
  const [from] = await findBackups(places, folder)
  const result = await restoreBackup({
    places,
    from: from!,
    to: library,
    recoveryCode,
  })
  return { library, result }
}

const wordingOf = async (library: OwnLibrary, id: string) =>
  new TextDecoder().decode((await library.store.loadVersion(id)).bytes)

describe('a backup', () => {
  it('brings everything back on another computer', async () => {
    const made = await setUp()
    const { library, folder } = made
    expect(await library.backup.status()).toBeNull()
    await library.backup.setUp({ folder })
    expect((await library.backup.status())?.completedAt).not.toBeNull()
    await trackerOf(library).startDraft({
      documentId: 'lease',
      draftId: 'draft',
      reason: null,
    })
    await library.backup.run()

    const { library: other, result } = await restore(made)
    expect([...result.restored].sort()).toEqual([
      '',
      'Secret lease',
      'Secret will',
    ])
    expect(result).toMatchObject({
      alreadyThere: [],
      incomplete: [],
      missing: 0,
    })
    expect(await other.isEncrypted()).toBe(true)
    expect(await other.checkRecoveryCode(made.recoveryCode)).toBe(true)
    expect((await other.currentPerson())?.name).toBe('A. Smith')
    const listing = await trackerOf(other).listHistory('lease')
    expect(listing.isValid).toBe(true)
    expect(listing.versions).toEqual(
      (await trackerOf(library).listHistory('lease')).versions,
    )
    expect(listing.milestones).toHaveLength(1)
    expect(await trackerOf(other).listDrafts('lease')).toHaveLength(1)
    // Again, for whatever was missing the first time.
    const again = await restore(made, other)
    expect(again.result.restored).toEqual([])
    expect(again.result.alreadyThere).toHaveLength(3)
  })

  it('brings back who you are, whom you know and what you sent', async () => {
    const made = await setUp()
    const { library, folder } = made
    const { id } = (await library.currentPerson())!
    const own = async (documentId: string) =>
      library.store.saveVersion({
        documentId,
        baseVersionId: null,
        bytes: text('Mine'),
        reason: null,
      })
    const { versionId, confirmation } = await own('mine')
    const other = await openLibrary(createMemoryFiles(), {
      computerKeys: createMemoryKeys(),
    })
    await other.encrypt({ recoveryCode: await createRecoveryCode() })
    await other.setPersonName('Secret Jones')
    const theirs = await other.store.saveVersion({
      documentId: 'theirs',
      baseVersionId: null,
      bytes: text('Theirs'),
      reason: null,
    })
    await library.addHistory(
      await collectHistory(other, about('theirs', 'Theirs')),
    )
    const record: SentRecord = {
      id: 'sent-1',
      documentId: 'mine',
      versionId,
      included: 'document',
      versionIds: [versionId],
      recipients: ['Secret client'],
      note: null,
      sentAt: '2026-12-22T10:00:00.000Z',
      authorId: id,
      authorName: 'A. Smith',
      fileName: 'Secret.md',
      fileHash: 'a'.repeat(64),
      fileId: null,
    }
    await library.sent.addSent(record)
    await library.backup.setUp({ folder })
    for (const name of await readdir(folder, { recursive: true })) {
      const path = join(folder, name)
      if (!(await stat(path)).isFile()) continue
      expect(await readFile(path, 'latin1')).not.toMatch(/Secret|privateKey/)
    }

    // Deleted and brought back.
    await library.removeDocument('mine')
    await library.backup.run()
    const [gone] = await library.backup.listDeleted()
    await library.backup.restoreDeleted(gone!.key)
    expect(await library.sent.listSent('mine')).toEqual([record])

    // On a new computer.
    const { library: fresh } = await restore(made)
    expect((await fresh.currentPerson())?.id).toBe(id)
    expect(await fresh.sent.listSent('mine')).toEqual([record])
    const people = async (from: OwnLibrary) =>
      Object.fromEntries(
        (await from.listPeople()).map(({ key, isYou }) => [key, isYou]),
      )
    const key = confirmation!.key
    expect(await people(fresh)).toEqual({
      [key]: true,
      [theirs.confirmation!.key]: false,
    })
    await fresh.store.saveVersion({
      documentId: 'mine',
      baseVersionId: versionId,
      bytes: text('More'),
      reason: null,
    })
    expect((await fresh.store.loadVersion('mine')).meta.confirmation!.key).toBe(
      key,
    )

    // On one that was used before, which has a key of its own by now.
    const used = await openLibrary(createMemoryFiles(), {
      computerKeys: createMemoryKeys(),
    })
    await used.encrypt({ recoveryCode: await createRecoveryCode() })
    const before = await used.store.saveVersion({
      documentId: 'before',
      baseVersionId: null,
      bytes: text('Before'),
      reason: null,
    })
    await restore(made, used)
    expect(await people(used)).toEqual({
      [before.confirmation!.key]: true,
      [key]: true,
      [theirs.confirmation!.key]: false,
    })
  })

  it('holds nothing that can be read', async () => {
    const { library, folder } = await setUp()
    await library.backup.setUp({ folder })
    await library.removeDocument('will')
    await library.backup.run()
    for (const name of await readdir(folder, { recursive: true })) {
      const path = join(folder, name)
      if (!(await stat(path)).isFile()) continue
      expect(await readFile(path, 'latin1')).not.toMatch(/Secret|Smith|will/)
    }
  })

  it('is refused for a library that is not encrypted', async () => {
    const folder = newFolder()
    const library = await openLibrary(createMemoryFiles(), {
      backupPlaces: createBackupPlaces(newFolder()),
    })
    await expect(library.backup.setUp({ folder })).rejects.toMatchObject({
      code: 'not_encrypted',
    })
    expect(await readdir(folder)).toEqual([])
    await library.backup.run()
  })

  it('is refused where it would be no use', async () => {
    const { library, libraryFolder } = await setUp()
    for (const folder of [
      libraryFolder,
      join(libraryFolder, 'documents'),
      join(root, 'none'),
      'relative',
    ]) {
      await expect(library.backup.setUp({ folder })).rejects.toMatchObject({
        code: 'backup_unavailable',
      })
    }
    expect(await library.backup.status()).toBeNull()
  })

  it('catches up once its drive is back', async () => {
    const made = await setUp()
    const { library, folder } = made
    await library.backup.setUp({ folder })
    const before = await library.backup.status()
    await rename(folder, `${folder} away`)
    const { versionId } = (await library.store.loadVersion('lease')).meta
    await library.store.saveVersion({
      documentId: 'lease',
      baseVersionId: versionId,
      bytes: text('Secret three'),
      reason: null,
    })
    await expect(library.backup.run()).rejects.toMatchObject({
      code: 'backup_unavailable',
    })
    expect(existsSync(folder)).toBe(false)
    expect(await library.backup.status()).toEqual(before)
    await rename(`${folder} away`, folder)
    await library.backup.run()
    const { library: other } = await restore(made)
    expect(await wordingOf(other, 'lease')).toBe('Secret three')
  })

  it('takes in what other apps saved when asked for everything', async () => {
    const made = await setUp()
    await made.library.backup.setUp({ folder: made.folder })
    await saved(await made.open(), 'other', 'By another app')
    await made.library.backup.run({ everything: true })
    expect(await wordingOf((await restore(made)).library, 'other')).toBe(
      'By another app',
    )
  })

  it('can be stopped at any point, and goes on from there', async () => {
    for (let stopAfter = 1; ; stopAfter += 1) {
      const { places, kept } = createMemoryPlaces()
      const made = await setUp({ places })
      const { library, folder } = made
      let left = stopAfter
      const open = places.open.bind(places)
      places.open = (...where) => {
        const files = open(...where)
        return {
          ...files,
          replace: async (path, content) => {
            if ((left -= 1) < 0) throw new Error('Pulled out')
            await files.replace(path, content)
          },
        }
      }
      const wasStopped = await library.backup.setUp({ folder }).then(
        () => false,
        () => true,
      )
      expect(kept.size).toBe(1)
      left = Infinity
      // What did get there is sound, though not all of it.
      const partly = await restore(made).catch(() => null)
      for (const id of ['lease', 'will']) {
        if (await partly?.library.findDocument(id)) {
          expect(
            (await trackerOf(partly!.library).listHistory(id)).isValid,
          ).toBe(true)
        }
      }
      await library.backup.run()
      const { library: other, result } = await restore(made)
      expect(result.restored).toHaveLength(2)
      expect(result).toMatchObject({ incomplete: [], missing: 0 })
      expect(await wordingOf(other, 'lease')).toBe('Secret two')
      if (!wasStopped) {
        expect(stopAfter).toBeGreaterThan(10)
        break
      }
    }
  })

  it('says what has not arrived in a synced folder yet', async () => {
    const made = await setUp()
    const { library, folder } = made
    await library.backup.setUp({ folder })
    const [backup] = await readdir(folder)
    const documents = join(folder, backup!, 'documents')
    let removed = 0
    for (const name of await readdir(documents)) {
      const versions = join(documents, name, 'versions')
      if ((await readdir(versions)).length === 2) {
        await rm(join(versions, '2.json'))
      } else {
        await rm(join(documents, name), { recursive: true })
        removed += 1
      }
    }
    expect(removed).toBe(1)
    const { result } = await restore(made)
    expect(result).toMatchObject({
      restored: ['Secret lease'],
      incomplete: ['Secret lease'],
      missing: 1,
    })
  })

  it('opens with a new recovery code once it is backed up', async () => {
    const made = await setUp()
    await made.library.backup.setUp({ folder: made.folder })
    const recoveryCode = await createRecoveryCode()
    await made.library.replaceRecoveryCode(recoveryCode)
    await made.library.backup.run()
    await expect(restore(made)).rejects.toMatchObject({
      code: 'wrong_recovery_code',
    })
    const { result } = await restore({ ...made, recoveryCode })
    expect(result.restored).toHaveLength(2)
  })

  it('is left alone once it is turned off', async () => {
    const made = await setUp()
    await made.library.backup.setUp({ folder: made.folder })
    await made.library.backup.turnOff()
    await saved(made.library, 'later', 'Later')
    await made.library.backup.run()
    expect(await made.library.backup.status()).toBeNull()
    expect((await restore(made)).result.restored).toHaveLength(2)
  })
})

describe('a deleted document', () => {
  async function deleted() {
    const clock = { now: '2026-03-01T00:00:00.000Z' }
    const made = await setUp({ clock })
    await made.library.backup.setUp({ folder: made.folder })
    await made.library.removeDocument('will')
    await made.library.backup.run()
    return { ...made, clock }
  }

  it('is kept in the backup for thirty days', async () => {
    const { library, clock, ...made } = await deleted()
    const [found] = await library.backup.listDeleted()
    expect(found).toMatchObject({
      title: 'Secret will',
      deletedAt: '2026-03-01T00:00:00.000Z',
      keptUntil: '2026-03-31T00:00:00.000Z',
    })
    expect((await restore({ library, ...made })).result.restored).toEqual([
      'Secret lease',
    ])
    clock.now = '2026-03-30T23:59:59.000Z'
    await library.backup.run()
    expect(await library.backup.listDeleted()).toHaveLength(1)
    clock.now = '2026-03-31T00:00:00.000Z'
    await library.backup.run()
    expect(await library.backup.listDeleted()).toEqual([])
    const [backup] = await readdir(made.folder)
    const at = join(made.folder, backup!)
    expect(await readdir(join(at, 'documents'))).toHaveLength(1)
    expect(await readdir(join(at, 'deleted'))).toEqual([])
    expect(await made.files.list('deleted')).toEqual([])
  })

  it('can be brought back', async () => {
    const { library, ...made } = await deleted()
    const [found] = await library.backup.listDeleted()
    await library.backup.restoreDeleted(found!.key)
    expect(await wordingOf(library, 'will')).toBe('Secret will')
    expect(await library.backup.listDeleted()).toEqual([])
    expect((await restore({ library, ...made })).result.restored).toHaveLength(
      2,
    )
  })

  it('can be deleted for good at once, unlike one that was not', async () => {
    const { library, folder } = await deleted()
    const [found] = await library.backup.listDeleted()
    await library.backup.deleteForGood(found!.key)
    expect(await library.backup.listDeleted()).toEqual([])
    const [backup] = await readdir(folder)
    const [live] = await readdir(join(folder, backup!, 'documents'))
    for (const key of [live!, '../..', '']) {
      await expect(library.backup.deleteForGood(key)).rejects.toMatchObject({
        code: 'document_not_found',
      })
    }
  })

  it('keeps its own place when its id is used again', async () => {
    const { library, ...made } = await deleted()
    await saved(library, 'will', 'A new will')
    await library.backup.run()
    expect(await library.backup.listDeleted()).toHaveLength(1)
    const { library: other } = await restore({ library, ...made })
    expect(await wordingOf(other, 'will')).toBe('A new will')
  })

  it('is kept if it only went missing', async () => {
    const { library, clock, libraryFolder } = await deleted()
    await rm(join(libraryFolder, 'documents'), { recursive: true })
    clock.now = '2030-01-01T00:00:00.000Z'
    await library.backup.run({ everything: true })
    expect(await library.backup.listDeleted()).toMatchObject([
      { title: 'Secret lease', deletedAt: null, keptUntil: null },
    ])
  })
})
