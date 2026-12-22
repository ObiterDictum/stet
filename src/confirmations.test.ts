import { describe, expect, it } from 'bun:test'
import { strToU8, unzipSync, zipSync } from 'fflate'

import { saved, trackerOf } from '../test/library-rules'
import {
  checkConfirmations,
  chooseVersions,
  collectHistory,
  createMemoryFiles,
  createRecoveryCode,
  openLibrary,
  readHistoryFile,
  writeHistoryFile,
  type ComputerKeys,
  type DocumentHistory,
  type LibraryFiles,
  type OwnLibrary,
} from './index'

const text = (value: string) => new TextEncoder().encode(value)
const lease = { documentId: 'lease', title: 'Lease', fileExtension: 'md' }

function createKeys(): ComputerKeys {
  const kept = new Map<string, Uint8Array>()
  return {
    read: async (id) => kept.get(id) ?? null,
    keep: async (id, key) => void kept.set(id, key),
    forget: async (id) => void kept.delete(id),
  }
}

async function newLibrary(
  name: string | null = 'A. Smith',
  files: LibraryFiles = createMemoryFiles(),
  computerKeys = createKeys(),
) {
  const library = await openLibrary(files, { computerKeys })
  await library.encrypt({ recoveryCode: await createRecoveryCode() })
  if (name) await library.setPersonName(name)
  return library
}

async function save(library: OwnLibrary, ...wordings: string[]) {
  for (const wording of wordings) {
    const latest = await library.store
      .loadVersion('lease')
      .then(({ meta }) => meta.versionId)
      .catch(() => null)
    await library.store.saveVersion({
      documentId: 'lease',
      baseVersionId: latest,
      bytes: text(wording),
      reason: null,
    })
  }
}

const checked = async (history: DocumentHistory) => {
  const { versions, milestones } = await checkConfirmations({
    ...history,
    versions: history.versions.map(({ meta }) => meta),
  })
  return {
    versions: [...versions.values()].map(({ state }) => state),
    milestones: milestones.map(({ state }) => state),
  }
}

const ownKey = async (library: OwnLibrary) =>
  (await library.listPeople()).find(({ isYou }) => isYou)!.key

type RecordInFile = {
  formatVersion: number
  extensions?: Record<string, unknown>
  versions: {
    confirmation?: { key: string }
    leftOutBefore?: { count: number }
  }[]
}

/** Changes the record in a file, without redoing anything it does not. */
function altered(file: Uint8Array, change: (record: RecordInFile) => void) {
  const files = unzipSync(file)
  const record: RecordInFile = JSON.parse(
    new TextDecoder().decode(files['history.json']),
  )
  change(record)
  return zipSync({
    ...files,
    'history.json': strToU8(JSON.stringify(record)),
  })
}

describe('a confirmation', () => {
  it('is on everything someone saves in their own name', async () => {
    const library = await newLibrary()
    await save(library, 'One', 'Two')
    await trackerOf(library).addMilestone({
      documentId: 'lease',
      label: 'Agreed',
      ...(await library.currentPerson().then((person) => ({
        authorId: person!.id,
        authorName: person!.name,
      }))),
    })
    const history = await collectHistory(library, lease)
    expect(await checked(history)).toEqual({
      versions: ['confirmed', 'confirmed'],
      milestones: ['confirmed'],
    })
    // And still in a file, however it gets there.
    const read = await readHistoryFile(await writeHistoryFile(history))
    expect(read).toEqual(history)
  })

  it('is on nothing saved in the name of someone else', async () => {
    const library = await newLibrary()
    await saved(library, 'lease', 'One')
    const { id } = (await library.currentPerson())!
    await library.store.saveVersion({
      documentId: 'lease',
      baseVersionId: (await library.store.loadVersion('lease')).meta.versionId,
      bytes: text('Two'),
      reason: null,
      authorId: id,
      authorName: 'Somebody Else',
    })
    await save(library, 'Three')
    expect(
      (await checked(await collectHistory(library, lease))).versions,
    ).toEqual(['none', 'none', 'confirmed'])
  })

  it('needs an encrypted library, as its key could be copied', async () => {
    const files = createMemoryFiles()
    const library = await openLibrary(files, { computerKeys: createKeys() })
    await save(library, 'One')
    expect(await files.read('confirmation-key.json')).toBeNull()
    await library.encrypt({ recoveryCode: await createRecoveryCode() })
    await save(library, 'Two')
    expect(
      (await checked(await collectHistory(library, lease))).versions,
    ).toEqual(['none', 'confirmed'])
    expect(
      new TextDecoder().decode((await files.read('confirmation-key.json'))!),
    ).not.toContain('privateKey')
  })

  it('never keeps work from being saved', async () => {
    const files = createMemoryFiles()
    const keys = createKeys()
    await save(await newLibrary('A. Smith', files, keys), 'One', 'Two', 'Three')
    const reopen = async () => openLibrary(files, { computerKeys: keys })
    const [home] = await files.list('documents')
    const early = `documents/${home!}/versions/2.json`
    const intact = (await files.read(early))!
    await files.replace(early, text('damaged'))
    await save(await reopen(), 'Four')
    await files.replace(early, intact)
    await files.replace('confirmation-key.json', text('damaged'))
    const library = await reopen()
    await save(library, 'Five')
    expect(
      (await checked(await collectHistory(library, lease))).versions,
    ).toEqual(['confirmed', 'confirmed', 'confirmed', 'none', 'none'])
  })

  it('has one key, whichever apps save first', async () => {
    const files = createMemoryFiles()
    const keys = createKeys()
    const one = await newLibrary('A. Smith', files, keys)
    const two = await openLibrary(files, { computerKeys: keys })
    await Promise.all(
      [one, two].map(async (library, index) =>
        library.store.saveVersion({
          documentId: `document ${String(index)}`,
          baseVersionId: null,
          bytes: text('One'),
          reason: null,
        }),
      ),
    )
    const [first, second] = await Promise.all(
      [0, 1].map(
        async (index) =>
          (await one.store.loadVersion(`document ${String(index)}`)).meta,
      ),
    )
    expect(first!.confirmation!.key).toBe(second!.confirmation!.key)
  })

  it('holds where another app added the version before', async () => {
    const files = createMemoryFiles()
    const keys = createKeys()
    const one = await newLibrary('A. Smith', files, keys)
    const two = await openLibrary(files, { computerKeys: keys })
    await save(one, 'One')
    await save(two, 'Two', 'Three')
    await save(one, 'Four')
    // The same id again, for another document.
    await two.removeDocument('lease')
    await save(two, 'New')
    await save(one, 'Newer', 'Newest')
    expect((await checked(await collectHistory(one, lease))).versions).toEqual([
      'confirmed',
      'confirmed',
      'confirmed',
    ])
  })

  it('still holds with versions left out, and carries on after them', async () => {
    const library = await newLibrary()
    await save(library, 'One', 'Two', 'Three', 'Four', 'Five')
    const whole = await collectHistory(library, lease)
    const ids = whole.versions.map(({ meta }) => meta.versionId)
    const some = await chooseVersions(whole, [ids[1]!, ids[4]!])
    expect((await checked(some)).versions).toEqual(['confirmed', 'confirmed'])

    const other = await newLibrary('B. Jones')
    await other.addHistory(await readHistoryFile(await writeHistoryFile(some)))
    await save(other, 'Six', 'Seven')
    expect(
      (await checked(await collectHistory(other, lease))).versions,
    ).toEqual(Array(4).fill('confirmed'))
  })

  it('shows a wrong count of the versions left out', async () => {
    const library = await newLibrary()
    await save(library, 'One', 'Two', 'Three')
    const whole = await collectHistory(library, lease)
    const file = await writeHistoryFile(
      await chooseVersions(whole, [whole.versions[2]!.meta.versionId]),
    )
    const files = unzipSync(file)
    const renamed = zipSync({
      'history.json': files['history.json']!,
      'versions/2.md': files['versions/3.md']!,
    })
    await expect(
      readHistoryFile(
        altered(renamed, (record) => {
          record.versions[0]!.leftOutBefore!.count = 1
        }),
      ),
    ).rejects.toMatchObject({ code: 'confirmation_mismatch' })
  })

  it('shows a name changed by someone who redid the rest', async () => {
    const library = await newLibrary()
    await save(library, 'One')
    const history = await collectHistory(library, lease)
    const [version] = history.versions
    const forged = {
      ...history,
      versions: [
        { ...version!, meta: { ...version!.meta, authorName: 'B. Jones' } },
      ],
    }
    await expect(writeHistoryFile(forged)).rejects.toMatchObject({
      code: 'confirmation_mismatch',
    })
    const other = await newLibrary()
    await expect(other.addHistory(forged)).rejects.toMatchObject({
      code: 'confirmation_mismatch',
    })
    expect(await other.findDocument('lease')).toBeNull()
    // Nor does it fit another document.
    await expect(
      other.addHistory({ ...history, documentId: 'will' }),
    ).rejects.toMatchObject({ code: 'confirmation_mismatch' })
  })

  it('by a method not known yet is said to be so', async () => {
    const library = await newLibrary()
    await save(library, 'One')
    const file = altered(
      await writeHistoryFile(await collectHistory(library, lease)),
      (record) => {
        record.versions[0]!.confirmation!.key = 'ml-dsa-87:AAAA'
      },
    )
    expect((await checked(await readHistoryFile(file))).versions).toEqual([
      'unknown',
    ])
  })
})

describe('the people a library knows', () => {
  it('are those whose documents were added to it', async () => {
    const [ours, theirs, stranger] = await Promise.all([
      newLibrary('A. Smith'),
      newLibrary('B. Jones'),
      newLibrary('B. Jones'),
    ])
    await save(theirs, 'One')
    await save(stranger, 'One')
    await ours.addHistory(await collectHistory(theirs, lease))
    const keys = (await ours.listPeople()).map(({ key, name, isYou }) => ({
      key,
      name,
      isYou,
    }))
    expect(keys).toEqual([
      { key: await ownKey(theirs), name: 'B. Jones', isYou: false },
    ])
    expect(keys[0]!.key).not.toBe(await ownKey(stranger))
  })
})

describe('a history file', () => {
  it('of the first version has no confirmations', async () => {
    const library = await newLibrary()
    await save(library, 'One')
    const file = await writeHistoryFile(await collectHistory(library, lease))
    await expect(
      readHistoryFile(
        altered(file, (record) => {
          record.formatVersion = 1
        }),
      ),
    ).rejects.toMatchObject({ code: 'invalid_history_file' })
    const old = altered(file, (record) => {
      record.formatVersion = 1
      delete record.versions[0]!.confirmation
    })
    expect((await checked(await readHistoryFile(old))).versions).toEqual([
      'none',
    ])
  })

  it('may hold extensions, which are ignored', async () => {
    const library = await newLibrary()
    await save(library, 'One')
    const history = await collectHistory(library, lease)
    const file = altered(await writeHistoryFile(history), (record) => {
      record.extensions = { 'example.vouched-names': [{ any: 'thing' }] }
    })
    expect(await readHistoryFile(file)).toEqual(history)
  })
})
