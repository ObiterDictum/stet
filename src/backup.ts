import { z } from 'zod'

import { TrackerRefusalError } from './errors'
import { sha256Hex } from './hash'
import { collectHistory } from './history-file'
import type { DocumentLibrary } from './library'
import { damaged, encodeRecord, type LibraryFiles } from './library-files'
import { isSealed } from './seal'

/** How long a deleted document can still be brought back from a backup. */
export const KEEP_DELETED_DAYS = 30
const DAY = 24 * 60 * 60 * 1_000

/** Folders outside the library that a backup can be kept in. */
export interface BackupPlaces {
  /** Refuses with `backup_unavailable` if nothing can be kept there. */
  check(folder: string): Promise<void>
  /** The names of the folders in it, or none if it is not there. */
  list(folder: string): Promise<readonly string[]>
  /** A folder of that name in it. Does not have to be there yet. */
  open(folder: string, name: string): LibraryFiles
}

export type BackupStatus = {
  /** The folder that was chosen, and the backup's own folder in it. */
  readonly folder: string
  readonly name: string
  /** When everything had last been backed up. */
  readonly completedAt: string | null
}

export type DeletedDocument = {
  /** Which backed-up document this is, as its own id may be in use again. */
  readonly key: string
  readonly title: string
  /** `null` if it went missing without anyone deleting it. Then it is kept. */
  readonly deletedAt: string | null
  readonly keptUntil: string | null
}

export interface LibraryBackup {
  /** `null` if none is set up. */
  status(): Promise<BackupStatus | null>
  /**
   * Starts a backup in this folder. The library has to be encrypted. An earlier
   * backup is no longer added to, but stays where it is.
   */
  setUp(input: { readonly folder: string }): Promise<void>
  /** Stops backing up. The backup stays where it is. */
  turnOff(): Promise<void>
  /**
   * Backs up what this app has changed since the last time, or everything that
   * is missing the first time. Ask for `everything` now and then, as other apps
   * change the library too. Does nothing if no backup is set up.
   */
  run(input?: { readonly everything?: boolean }): Promise<void>
  /** What is in the backup but no longer in the library. */
  listDeleted(): Promise<readonly DeletedDocument[]>
  restoreDeleted(key: string): Promise<void>
  /** Deletes it from the backup without waiting. */
  deleteForGood(key: string): Promise<void>
}

const SETTINGS = 'backup-settings.json'
const DONE = 'backup-done.json'
const MARKER = 'backup.json'
export const BACKUP_NAME = /^Stet backup [0-9a-f]{8}$/
const HOME = /^documents\/([0-9a-f]{32})\//
const COPY = /^([0-9a-f]{32})\.[0-9a-f]{16}$/
const NUMBERED = /^[1-9]\d*\.json$/
const HASHED = /^[0-9a-f]{32}\.json$/

const settingsSchema = z.object({
  folder: z.string().min(1).max(10_000),
  name: z.string().regex(BACKUP_NAME),
})
const doneSchema = z.object({ name: z.string(), completedAt: z.string() })
const markerSchema = z.object({
  format: z.literal('stet-backup'),
  formatVersion: z.number().int().positive(),
  updatedAt: z.string().max(100).nullable(),
  documents: z.number().int().nonnegative(),
})
type Marker = z.infer<typeof markerSchema>
const copySchema = z.object({
  updatedAt: z.string().max(100),
  versions: z.number().int().nonnegative(),
  milestones: z.number().int().nonnegative(),
})
type Copy = z.infer<typeof copySchema>
const deletedSchema = z.object({ deletedAt: z.string().max(100) })

function parse<T>(path: string, content: Uint8Array, schema: z.ZodType<T>): T {
  try {
    return schema.parse(JSON.parse(new TextDecoder().decode(content)))
  } catch {
    throw damaged(path)
  }
}

const isSame = (a: Uint8Array | null, b: Uint8Array) =>
  a !== null && a.length === b.length && a.every((byte, at) => byte === b[at])

/** Whether these files are a backup, and what it says of itself. */
export async function readBackupMarker(
  files: LibraryFiles,
): Promise<Marker | null> {
  const content = await files.read(MARKER)
  if (!content) return null
  const marker = parse(MARKER, content, markerSchema)
  if (marker.formatVersion > 1) throw new TrackerRefusalError('newer_library')
  return marker
}

export async function readCopy(
  files: LibraryFiles,
  name: string,
): Promise<Copy | null> {
  const path = `documents/${name}/${MARKER}`
  const content = await files.read(path)
  return content && parse(path, content, copySchema)
}

const homeOfCopy = (name: string) => COPY.exec(name)?.[1]

/** The documents in a backup, told apart from what else may be there. */
export async function listCopies(files: LibraryFiles) {
  return (await files.list('documents')).filter((name) => homeOfCopy(name))
}

export async function listDeletedCopies(files: LibraryFiles) {
  return new Set(
    (await files.list('deleted'))
      .filter((name) => name.endsWith('.json'))
      .map((name) => name.slice(0, -'.json'.length)),
  )
}

/** Some of the documents in a backup, laid out as a library to read from. */
export function viewCopies(
  backup: LibraryFiles,
  copies: readonly string[],
): LibraryFiles {
  const places = new Map(copies.map((name) => [homeOfCopy(name)!, name]))
  const at = (path: string) => {
    const [, home, rest] = /^documents\/([^/]+)(.*)$/.exec(path) ?? []
    if (home === undefined) return path
    return `documents/${places.get(home) ?? 'none'}${rest ?? ''}`
  }
  const refuse = async () => {
    throw new Error('A backup is only read from here.')
  }
  return {
    read: async (path) => backup.read(at(path)),
    list: async (folder) =>
      folder === 'documents' ? [...places.keys()] : backup.list(at(folder)),
    // Opening a library adds this if it is new, which a backup never is.
    async create(path) {
      if (path === 'library.json' && (await backup.read(path))) return false
      return refuse()
    },
    replace: refuse,
    remove: refuse,
  }
}

export function createBackup(options: {
  /** As they are kept, which is encrypted. */
  readonly kept: LibraryFiles
  readonly files: LibraryFiles
  readonly places: BackupPlaces | null
  readonly now: () => string
  isEncrypted(): Promise<boolean>
  /** Opens other files that have the key of this library. */
  openWithSameKey(files: LibraryFiles): Promise<DocumentLibrary>
  addHistory: DocumentLibrary['addHistory']
}) {
  const { kept, files, places, now } = options
  const changed = new Set<string>()
  /** The backup that is known to have all but what changed since. */
  let complete: string | null = null

  async function readFile<T>(path: string, schema: z.ZodType<T>) {
    const content = await files.read(path)
    return content && parse(path, content, schema)
  }
  const readSettings = async () => readFile(SETTINGS, settingsSchema)

  async function openTarget() {
    const settings = await readSettings()
    if (!settings || !places) return null
    const target = places.open(settings.folder, settings.name)
    // Never made anew here: the drive may just not be connected.
    if (!(await readBackupMarker(target))) {
      throw new TrackerRefusalError('backup_unavailable')
    }
    return { target, settings }
  }

  async function requireTarget() {
    const opened = await openTarget()
    if (!opened) throw new TrackerRefusalError('backup_unavailable')
    return opened.target
  }

  /** What tells a document from another that had the same id before it. */
  async function copyNameOf(home: string): Promise<string | null> {
    const first = await kept.read(`documents/${home}/versions/1.json`)
    if (!first) return null
    if (!isSealed(first)) throw damaged(`documents/${home}`)
    return `${home}.${(await sha256Hex(first)).slice(0, 16)}`
  }

  /**
   * Copies a file as it is kept. What is not encrypted never gets out. A file is
   * put in place whole, as a drive may be pulled out at any time.
   */
  async function copy(target: LibraryFiles, from: string, to: string) {
    const content = await kept.read(from)
    if (!content) return false
    if (!isSealed(content)) throw damaged(from)
    if (!isSame(await target.read(to), content)) {
      await target.replace(to, content)
    }
    return true
  }

  async function backUpDocument(target: LibraryFiles, home: string) {
    const name = await copyNameOf(home)
    if (!name) return
    const from = `documents/${home}`
    const to = `documents/${name}`
    const numbered = async (folder: string) =>
      (await kept.list(`${from}/${folder}`)).filter((file) =>
        NUMBERED.test(file),
      )
    // Listed before the content, which is always kept before its version.
    const versions = (await numbered('versions')).sort(
      (a, b) => parseInt(b, 10) - parseInt(a, 10),
    )
    const milestones = await numbered('milestones')
    const content = (await kept.list(`${from}/content`)).filter((file) =>
      /^[0-9a-f]{64}$/.test(file),
    )
    const sent = (await kept.list(`${from}/sent`)).filter((file) =>
      HASHED.test(file),
    )
    let isWhole = true
    for (const [folder, names] of [
      ['content', content],
      ['milestones', milestones],
      ['sent', sent],
      // The first version last, as a document is not there until it is.
      ['versions', versions],
    ] as const) {
      const there = new Set(await target.list(`${to}/${folder}`))
      for (const file of names) {
        // None of these ever change.
        if (there.has(file)) continue
        const path = `${folder}/${file}`
        isWhole &&= await copy(target, `${from}/${path}`, `${to}/${path}`)
      }
    }
    isWhole &&= await copy(
      target,
      `${from}/document.json`,
      `${to}/document.json`,
    )
    await copy(target, `${from}/draft.json`, `${to}/draft.json`)
    if (!isWhole) {
      // Fine if it was removed meanwhile.
      if ((await copyNameOf(home)) === name) throw damaged(from)
      return
    }
    const before = await readCopy(target, name).catch(() => null)
    if (
      before?.versions !== versions.length ||
      before.milestones !== milestones.length
    ) {
      await target.replace(
        `${to}/${MARKER}`,
        encodeRecord({
          updatedAt: now(),
          versions: versions.length,
          milestones: milestones.length,
        } satisfies Copy),
      )
    }
  }

  async function deletedAt(name: string): Promise<string | null> {
    const record = await readFile(`deleted/${name}.json`, deletedSchema)
    return record?.deletedAt ?? null
  }

  const isLive = async (name: string) =>
    (await copyNameOf(homeOfCopy(name)!)) === name

  async function forget(target: LibraryFiles, name: string) {
    await target.remove(`documents/${name}`)
    await target.remove(`deleted/${name}.json`)
    await kept.remove(`deleted/${name}.json`)
  }

  const keptUntil = (deleted: string) =>
    new Date(Date.parse(deleted) + KEEP_DELETED_DAYS * DAY).toISOString()

  async function backUpDeletions(target: LibraryFiles) {
    for (const name of await listDeletedCopies(kept)) {
      if (!homeOfCopy(name)) continue
      const at = await deletedAt(name)
      // Deleting a document starts by noting it, so it may still be there.
      if (at === null || (await isLive(name))) continue
      if (keptUntil(at) <= now()) await forget(target, name)
      else {
        const path = `deleted/${name}.json`
        await copy(target, path, path)
      }
    }
  }

  async function runOnce(everything: boolean) {
    const opened = await openTarget()
    if (!opened) return
    const { target, settings } = opened
    const isFull = everything || complete !== settings.name
    const homes = isFull ? await kept.list('documents') : [...changed]
    changed.clear()
    try {
      for (const path of ['library.json', 'encryption.json']) {
        const content = await kept.read(path)
        if (!content) throw damaged(path)
        if (!isSame(await target.read(path), content)) {
          await target.replace(path, content)
        }
      }
      const people = (await kept.list('people')).filter((file) =>
        HASHED.test(file),
      )
      for (const path of [
        'person.json',
        'confirmation-key.json',
        ...people.map((file) => `people/${file}`),
      ]) {
        await copy(target, path, path)
      }
      for (const home of homes) await backUpDocument(target, home)
      await backUpDeletions(target)
      const completedAt = now()
      await target.replace(
        MARKER,
        encodeRecord({
          format: 'stet-backup',
          formatVersion: 1,
          updatedAt: completedAt,
          documents: (await kept.list('documents')).length,
        } satisfies Marker),
      )
      await files.replace(
        DONE,
        encodeRecord({ name: settings.name, completedAt }),
      )
      complete = settings.name
    } catch (error) {
      complete = null
      throw error
    }
  }

  let last: Promise<unknown> = Promise.resolve()
  /** One thing at a time, as they would get in each other's way. */
  async function inTurn<T>(work: () => Promise<T>): Promise<T> {
    const mine = last.then(work, work)
    last = mine.catch(() => undefined)
    return mine
  }

  const run = async (everything: boolean) =>
    inTurn(async () => {
      try {
        await runOnce(everything)
      } catch (error) {
        if (error instanceof TrackerRefusalError) throw error
        // A full disk, a drive pulled out, a folder that cannot be written to.
        throw new TrackerRefusalError(
          'backup_unavailable',
          `The backup could not be written: ${String(error)}`,
        )
      }
    })

  const backup: LibraryBackup = {
    async status() {
      const settings = await readSettings()
      if (!settings) return null
      const done = await readFile(DONE, doneSchema)
      const completedAt = done?.name === settings.name ? done.completedAt : null
      return { ...settings, completedAt }
    },

    async setUp({ folder }) {
      if (!places) throw new TrackerRefusalError('backup_unavailable')
      if (!(await options.isEncrypted())) {
        throw new TrackerRefusalError('not_encrypted')
      }
      await places.check(folder)
      const id = globalThis.crypto.randomUUID().slice(0, 8)
      const name = `Stet backup ${id}`
      await places.open(folder, name).replace(
        MARKER,
        encodeRecord({
          format: 'stet-backup',
          formatVersion: 1,
          updatedAt: null,
          documents: 0,
        } satisfies Marker),
      )
      await files.replace(SETTINGS, encodeRecord({ folder, name }))
      await run(true)
    },

    async turnOff() {
      await inTurn(async () => kept.remove(SETTINGS))
    },

    async run({ everything = false } = {}) {
      await run(everything)
    },

    async listDeleted() {
      const target = await requireTarget()
      const found: DeletedDocument[] = []
      for (const key of await listCopies(target)) {
        if (await isLive(key)) continue
        const at = await deletedAt(key)
        const view = await options.openWithSameKey(viewCopies(target, [key]))
        const [document] = (await view.listDocuments()).documents
        found.push({
          key,
          title: document?.title ?? '',
          deletedAt: at,
          keptUntil: at && keptUntil(at),
        })
      }
      return found
    },

    async restoreDeleted(key) {
      await inTurn(async () => {
        const target = await requireTarget()
        if (!(await listCopies(target)).includes(key)) {
          throw new TrackerRefusalError('document_not_found')
        }
        const view = await options.openWithSameKey(viewCopies(target, [key]))
        const [document] = (await view.listDocuments()).documents
        if (!document) throw damaged(`documents/${key}`)
        await options.addHistory(await collectHistory(view, document), {
          sent: await view.sent.listSent(document.documentId),
        })
        // It has been added anew, so back that up before the old copy goes.
        await backUpDocument(target, homeOfCopy(key)!)
        await forget(target, key)
      })
    },

    async deleteForGood(key) {
      await inTurn(async () => {
        const target = await requireTarget()
        if (!COPY.test(key) || (await isLive(key))) {
          throw new TrackerRefusalError('document_not_found')
        }
        await forget(target, key)
      })
    },
  }

  return {
    backup,

    /** The same files, noting which documents are changed through them. */
    watch(watched: LibraryFiles): LibraryFiles {
      const note = (path: string) => {
        const home = HOME.exec(path)?.[1]
        if (home !== undefined) changed.add(home)
      }
      return {
        read: watched.read,
        list: watched.list,
        remove: watched.remove,
        async create(path, content) {
          const isAdded = await watched.create(path, content)
          note(path)
          return isAdded
        },
        async replace(path, content) {
          await watched.replace(path, content)
          note(path)
        },
      }
    },

    /**
     * Notes that a document is about to be deleted on purpose. Without this, a
     * backup keeps what it no longer finds in the library.
     */
    async noteDeletion(home: string) {
      if (!(await readSettings())) return
      const name = await copyNameOf(home.slice('documents/'.length))
      if (!name) return
      await files.replace(
        `deleted/${name}.json`,
        encodeRecord({ deletedAt: now() }),
      )
    },
  }
}
