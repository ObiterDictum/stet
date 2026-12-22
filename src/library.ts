import { z } from 'zod'

import { canonicalJson } from './canonical-json'
import { orderVerifiedSnapshots } from './chain'
import { checkConfirmations } from './confirmations'
import { createBackup, type BackupPlaces, type LibraryBackup } from './backup'
import type { DraftStore, SeparateDraft } from './drafts'
import { TrackerRefusalError } from './errors'
import { sha256Hex } from './hash'
import type { DocumentHistory } from './history-file'
import {
  openLibraryFiles,
  type LibraryEncryption,
  type OpenFilesOptions,
} from './library-encryption'
import {
  createIdentity,
  keepIdentity,
  NOBODY,
  type Identity,
  type KnownPerson,
  type Person,
} from './identity'
import { damaged, encodeRecord, type LibraryFiles } from './library-files'
import type { MilestoneStore } from './milestones'
import { nextHistoryPosition, type HistoryPosition } from './receipts'
import { sentRecordSchema, type SentRecord, type SentStore } from './sent'
import {
  documentVersionMetaSchema,
  milestoneSchema,
  separateDraftSchema,
  type Confirmation,
  type Milestone,
} from './schema'
import {
  VersionStoreError,
  type VersionMeta,
  type VersionSnapshot,
  type VersionStore,
} from './storage'

export type LibraryDocument = {
  readonly documentId: string
  /** Empty until it is described. */
  readonly title: string
  /** What a version is as a file of its own, such as `docx`. May be empty. */
  readonly fileExtension: string
}

export type LibraryListing = {
  readonly documents: readonly LibraryDocument[]
  /**
   * Where something is kept that cannot be read. It is left as it is. Versions
   * are checked when they are read, not here.
   */
  readonly unreadable: readonly string[]
}

/**
 * Where documents and their histories live, whichever app they are used from.
 * One may be on a person's own computer, another on a server that somebody
 * looks after for them. Several apps may use one at the same time.
 */
export interface DocumentLibrary {
  readonly store: VersionStore
  readonly milestones: MilestoneStore
  readonly drafts: DraftStore
  /** Who documents were sent to. Never part of a history or its file. */
  readonly sent: SentStore
  listDocuments(): Promise<LibraryListing>
  /** `null` if the library does not have it. */
  findDocument(documentId: string): Promise<LibraryDocument | null>
  /** Names a document that has been saved. */
  describeDocument(document: LibraryDocument): Promise<void>
  /** Forgets a document with all its versions. */
  removeDocument(documentId: string): Promise<void>
  /** Adds a document that the library does not have, with its whole history. */
  addHistory(
    history: DocumentHistory,
    options?: { readonly sent?: readonly SentRecord[] },
  ): Promise<void>
  /** Nobody, until they have said who they are. */
  currentPerson(): Promise<Person | null>
  /**
   * Whose keys have confirmed something in a document that was added, and your
   * own. Ask before adding one, as its keys are remembered from then on.
   */
  listPeople(): Promise<readonly KnownPerson[]>
}

export type LibraryOptions = OpenFilesOptions & {
  /** Without it, the library cannot be backed up. */
  readonly backupPlaces?: BackupPlaces
  readonly now?: () => string
  readonly nextVersionId?: () => string
}

export type OwnLibrary = DocumentLibrary &
  LibraryEncryption & {
    readonly backup: LibraryBackup
    /** Says who is using the library, or changes their name. */
    setPersonName(name: string): Promise<Person>
  }

const NUMBERED = /^([1-9]\d*)\.json$/

const documentSchema = z
  .object({
    documentId: z.string().min(1).max(255),
    title: z.string().max(1_000),
    fileExtension: z.string().regex(/^[a-z0-9]{0,16}$/),
  })
  .strict()

/** Opens the library kept in these files, or starts one. */
export async function openLibrary(
  keptFiles: LibraryFiles,
  options: LibraryOptions = {},
): Promise<OwnLibrary> {
  const opened = await openLibraryFiles(keptFiles, options)
  const { encryption, getKey } = opened
  const now = options.now ?? (() => new Date().toISOString())
  const { backup, watch, noteDeletion } = createBackup({
    kept: keptFiles,
    files: opened.files,
    places: options.backupPlaces ?? null,
    now,
    isEncrypted: encryption.isEncrypted,
    openWithSameKey: async (others) =>
      openLibrary(others, {
        computerKeys: {
          read: getKey,
          keep: async () => undefined,
          forget: async () => undefined,
        },
      }),
    addHistory: async (history, more) => addHistory(history, more),
  })
  const files = watch(opened.files)
  const identity: Identity = createIdentity({
    files,
    now,
    isEncrypted: encryption.isEncrypted,
    beforeConfirming: opened.requireNewer,
  })
  const { currentPerson, listPeople, setPersonName } = identity
  // Not a count: apps and people working apart must not reuse an id.
  const nextVersionId =
    options.nextVersionId ?? (() => `ver_${globalThis.crypto.randomUUID()}`)

  async function readJson<T>(
    path: string,
    schema: z.ZodType<T>,
  ): Promise<T | null> {
    const content = await files.read(path)
    if (!content) return null
    try {
      return schema.parse(JSON.parse(new TextDecoder().decode(content)))
    } catch {
      throw damaged(path)
    }
  }

  // Ids come from other people's files too, so none is ever used as a path.
  const homeOf = async (documentId: string) =>
    `documents/${(await sha256Hex(new TextEncoder().encode(documentId))).slice(0, 32)}`

  /** How many numbered files there are, once none is missing between them. */
  async function count(folder: string): Promise<number> {
    const numbers = (await files.list(folder))
      .map((name) => Number(NUMBERED.exec(name)?.[1]))
      .filter((number) => Number.isInteger(number))
    const last = Math.max(0, ...numbers)
    if (last !== numbers.length) throw damaged(folder)
    return last
  }

  function notFound(documentId: string): VersionStoreError {
    return new VersionStoreError(
      'document_not_found',
      `Document ${documentId} has no saved versions.`,
    )
  }

  /** A document is there once its first version is. */
  const exists = async (home: string) =>
    (await files.read(`${home}/versions/1.json`)) !== null

  async function readDocument(home: string): Promise<LibraryDocument> {
    const path = `${home}/document.json`
    const document = await readJson(path, documentSchema)
    if (!document) throw damaged(path)
    return document
  }

  async function versionCount(documentId: string, home: string) {
    if (!(await exists(home))) throw notFound(documentId)
    return count(`${home}/versions`)
  }

  async function readMeta(home: string, number: number): Promise<VersionMeta> {
    const path = `${home}/versions/${String(number)}.json`
    const meta = await readJson(path, documentVersionMetaSchema)
    if (!meta) throw damaged(path)
    return meta
  }

  async function readAllMeta(documentId: string, home: string) {
    const total = await versionCount(documentId, home)
    return Promise.all(
      Array.from({ length: total }, (_, index) => readMeta(home, index + 1)),
    )
  }

  /** Where a version was last seen. Checked against what is there now. */
  const seen = new Map<string, number>()

  async function findMeta(
    documentId: string,
    versionId?: string,
  ): Promise<VersionMeta> {
    const home = await homeOf(documentId)
    const total = await versionCount(documentId, home)
    if (versionId === undefined) return readMeta(home, total)
    const key = `${home} ${versionId}`
    const guess = seen.get(key)
    if (guess !== undefined && guess <= total) {
      const meta = await readMeta(home, guess)
      if (meta.versionId === versionId) return meta
    }
    const versions = await readAllMeta(documentId, home)
    versions.forEach((meta, index) =>
      seen.set(`${home} ${meta.versionId}`, index + 1),
    )
    const found = versions.find((meta) => meta.versionId === versionId)
    if (found) return found
    throw new VersionStoreError(
      'version_not_found',
      `Version ${versionId} was not found for document ${documentId}.`,
    )
  }

  /** Versions with the same content share a file, which never changes. */
  async function keepContent(home: string, hash: string, bytes: Uint8Array) {
    await files.create(`${home}/content/${hash}`, bytes)
  }

  async function readContent(home: string, meta: VersionMeta) {
    const path = `${home}/content/${meta.contentHash}`
    const bytes = await files.read(path)
    if (!bytes) throw damaged(path)
    return bytes
  }

  /** The last place worked out in each document, and which file that was. */
  const places = new Map<string, HistoryPosition & { readonly file: number }>()

  /** The place of the last of `total` versions, without reading them all. */
  async function lastPosition(home: string, total: number) {
    const known = places.get(home)
    // Versions never change, but the document may have been removed since.
    const isStill =
      known !== undefined &&
      known.file <= total &&
      canonicalJson(await readMeta(home, known.file)) ===
        canonicalJson(known.meta)
    let last = isStill ? known : undefined
    for (let file = (last?.file ?? 0) + 1; file <= total; file += 1) {
      last = {
        ...(await nextHistoryPosition(last, await readMeta(home, file))),
        file,
      }
    }
    if (last) places.set(home, last)
    return last
  }

  /** Work is saved unconfirmed rather than not at all if a file is damaged. */
  async function confirm(make: () => Promise<Confirmation | undefined>) {
    try {
      return await make()
    } catch (error) {
      if (
        error instanceof TrackerRefusalError &&
        error.code === 'integrity_mismatch'
      ) {
        return undefined
      }
      throw error
    }
  }

  /** Clears what was left by something that stopped halfway. */
  async function clearUnfinished(home: string) {
    if ((await files.list(home)).length > 0 && !(await exists(home))) {
      await files.remove(home)
    }
  }

  async function append(input: {
    readonly documentId: string
    readonly baseVersionId: string | null | undefined
    readonly bytes: (home: string) => Promise<Uint8Array>
    readonly reason: string | null
    readonly lineage?: VersionMeta['lineage']
    readonly restoredFromVersionId?: string
    readonly authorId?: string
    readonly authorName?: string
  }): Promise<VersionMeta> {
    const { documentId, baseVersionId } = input
    const home = await homeOf(documentId)
    const isNew = !(await exists(home))
    if (isNew && baseVersionId !== null) throw notFound(documentId)
    const total = isNew ? 0 : await count(`${home}/versions`)
    const latest = isNew ? null : (await readMeta(home, total)).versionId
    const stale = () =>
      new VersionStoreError(
        'stale_base_version',
        `Document ${documentId} has a newer version than ${String(baseVersionId ?? latest)}.`,
      )
    if (baseVersionId !== undefined && baseVersionId !== latest) throw stale()
    if (isNew) await clearUnfinished(home)

    const bytes = await input.bytes(home)
    const contentHash = await sha256Hex(bytes)
    const isNamed =
      input.authorId !== undefined || input.authorName !== undefined
    const person = isNamed ? null : ((await currentPerson()) ?? NOBODY)
    const unconfirmed: VersionMeta = {
      versionId: nextVersionId(),
      parentVersionId: latest,
      contentHash,
      authorId: input.authorId ?? person?.id ?? NOBODY.id,
      authorName: input.authorName ?? person?.name ?? NOBODY.name,
      createdAt: now(),
      reason: input.reason,
      ...(input.lineage === undefined ? {} : { lineage: input.lineage }),
      ...(input.restoredFromVersionId === undefined
        ? {}
        : { restoredFromVersionId: input.restoredFromVersionId }),
    }
    const confirmation = await confirm(async () => {
      const confirmer = await identity.confirmerFor(unconfirmed)
      if (!confirmer) return undefined
      const last = await lastPosition(home, total)
      return confirmer.confirmVersion(
        documentId,
        await nextHistoryPosition(last, unconfirmed),
      )
    })
    const meta: VersionMeta = {
      ...unconfirmed,
      ...(confirmation ? { confirmation } : {}),
    }
    const record = encodeRecord(documentVersionMetaSchema.parse(meta))
    await keepContent(home, contentHash, bytes)
    if (isNew) {
      await files.create(
        `${home}/document.json`,
        encodeRecord({ documentId, title: '', fileExtension: '' }),
      )
    }
    // Whoever adds this file first has saved the next version.
    const path = `${home}/versions/${String(total + 1)}.json`
    if (!(await files.create(path, record))) throw stale()
    if (!isNew && !(await exists(home))) {
      await files.remove(home)
      throw notFound(documentId)
    }
    return meta
  }

  const store: VersionStore = {
    async loadVersion(documentId, versionId) {
      const meta = await findMeta(documentId, versionId)
      return { meta, bytes: await readContent(await homeOf(documentId), meta) }
    },
    async listVersions(documentId) {
      return readAllMeta(documentId, await homeOf(documentId))
    },
    async saveVersion({ bytes, ...input }) {
      const copy = new Uint8Array(bytes)
      return append({ ...input, bytes: async () => copy })
    },
    async restoreVersion({ targetVersionId, expectedBaseVersionId, ...input }) {
      const target = await findMeta(input.documentId, targetVersionId)
      return append({
        ...input,
        baseVersionId: expectedBaseVersionId,
        bytes: async (home) => readContent(home, target),
        restoredFromVersionId: targetVersionId,
      })
    },
  }

  const milestones: MilestoneStore = {
    async listMilestones(documentId) {
      const folder = `${await homeOf(documentId)}/milestones`
      const total = await count(folder)
      return Promise.all(
        Array.from({ length: total }, async (_, index) => {
          const path = `${folder}/${String(index + 1)}.json`
          const milestone = await readJson(path, milestoneSchema)
          if (!milestone) throw damaged(path)
          return milestone
        }),
      )
    },
    async addMilestone(added) {
      const home = await homeOf(added.documentId)
      if (!(await exists(home))) throw notFound(added.documentId)
      const unconfirmed = milestoneSchema.parse(added)
      const confirmation = await confirm(async () =>
        (await identity.confirmerFor(unconfirmed))?.confirmMilestone(
          unconfirmed,
        ),
      )
      const milestone: Milestone = {
        ...unconfirmed,
        ...(confirmation ? { confirmation } : {}),
      }
      const folder = `${home}/milestones`
      const record = encodeRecord(milestoneSchema.parse(milestone))
      let number = (await count(folder)) + 1
      while (!(await files.create(`${folder}/${String(number)}.json`, record)))
        number += 1
      return milestone
    },
  }

  async function loadDraft(home: string): Promise<SeparateDraft | null> {
    return readJson(`${home}/draft.json`, separateDraftSchema)
  }

  const drafts: DraftStore = {
    async loadDraft(draftId) {
      return loadDraft(await homeOf(draftId))
    },
    async listDrafts(documentId) {
      const homes = await files.list('documents')
      const found = await Promise.all(
        homes.map((name) => loadDraft(`documents/${name}`)),
      )
      return found
        .filter((draft) => draft !== null)
        .filter((draft) => draft.documentId === documentId)
        .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt))
    },
    async saveDraft(draft) {
      const home = await homeOf(draft.draftId)
      if (!(await exists(home))) throw notFound(draft.draftId)
      await files.replace(
        `${home}/draft.json`,
        encodeRecord(separateDraftSchema.parse(draft)),
      )
    },
  }

  const sentPath = async (home: string, { id }: SentRecord) =>
    `${home}/sent/${(await sha256Hex(new TextEncoder().encode(id))).slice(0, 32)}.json`

  async function readSent(home: string): Promise<readonly SentRecord[]> {
    const names = await files.list(`${home}/sent`)
    const records = await Promise.all(
      names
        .filter((name) => name.endsWith('.json'))
        .map((name) => readJson(`${home}/sent/${name}`, sentRecordSchema)),
    )
    return records
      .filter((record) => record !== null)
      .sort((a, b) => Date.parse(a.sentAt) - Date.parse(b.sentAt))
  }

  const sent: SentStore = {
    async listSent(documentId) {
      const home = await homeOf(documentId)
      if (!(await exists(home))) throw notFound(documentId)
      return readSent(home)
    },
    async addSent(added) {
      const record = sentRecordSchema.parse(added)
      const home = await homeOf(record.documentId)
      const known = new Set(
        (await readAllMeta(record.documentId, home)).map(
          ({ versionId }) => versionId,
        ),
      )
      const missing = record.versionIds.find((id) => !known.has(id))
      if (missing !== undefined) {
        throw new VersionStoreError(
          'version_not_found',
          `Version ${missing} was not found for document ${record.documentId}.`,
        )
      }
      await opened.requireNewer()
      await files.create(await sentPath(home, record), encodeRecord(record))
    },
    async findSent({ fileHash, fileId }) {
      const homes = await files.list('documents')
      const all = await Promise.all(
        homes.map(async (name) => {
          const home = `documents/${name}`
          return (await exists(home)) ? readSent(home) : []
        }),
      )
      return all
        .flat()
        .filter(
          (record) =>
            (fileHash !== undefined && record.fileHash === fileHash) ||
            (fileId !== undefined && record.fileId === fileId),
        )
    },
  }

  async function addHistory(
    history: DocumentHistory,
    more: { readonly sent?: readonly SentRecord[] } = {},
  ): Promise<void> {
    const { documentId, title, fileExtension } = history
    const home = await homeOf(documentId)
    const taken = () =>
      new TrackerRefusalError(
        'document_exists',
        `Document ${documentId} is already in the library.`,
      )
    if (await exists(home)) throw taken()
    const versions: readonly VersionSnapshot[] = await orderVerifiedSnapshots(
      history.versions,
    )
    if (versions.length === 0) throw notFound(documentId)
    const about = documentSchema.parse({ documentId, title, fileExtension })
    const marks: readonly Milestone[] = history.milestones.map((milestone) =>
      milestoneSchema.parse(milestone),
    )
    const records = versions.map(({ meta }) =>
      encodeRecord(documentVersionMetaSchema.parse(meta)),
    )
    const sendings = (more.sent ?? []).map((record) =>
      sentRecordSchema.parse(record),
    )
    if (sendings.some((record) => record.documentId !== documentId)) {
      throw new TypeError('What was sent is another document.')
    }
    const metas = versions.map(({ meta }) => meta)
    const checked = await checkConfirmations({
      documentId,
      versions: metas,
      milestones: marks,
    })
    if (
      sendings.length > 0 ||
      [...metas, ...marks].some(({ confirmation }) => confirmation)
    ) {
      await opened.requireNewer()
    }

    await clearUnfinished(home)
    await files.replace(`${home}/document.json`, encodeRecord(about))
    if (history.draftOf) {
      await files.replace(
        `${home}/draft.json`,
        encodeRecord(separateDraftSchema.parse(history.draftOf)),
      )
    }
    for (const [index, milestone] of marks.entries()) {
      await files.replace(
        `${home}/milestones/${String(index + 1)}.json`,
        encodeRecord(milestone),
      )
    }
    for (const record of sendings) {
      await files.replace(await sentPath(home, record), encodeRecord(record))
    }
    await identity.meetAll(checked, metas, marks)
    // The first version last, as the document is not there until it is.
    for (let index = versions.length - 1; index >= 0; index -= 1) {
      const { meta, bytes } = versions[index]!
      await keepContent(home, meta.contentHash, bytes)
      const path = `${home}/versions/${String(index + 1)}.json`
      if (!(await files.create(path, records[index]!))) throw taken()
    }
  }

  const library: OwnLibrary = {
    ...encryption,
    backup,
    store,
    milestones,
    drafts,
    sent,
    currentPerson,
    listPeople,
    setPersonName,

    async listDocuments() {
      const documents: LibraryDocument[] = []
      const unreadable: string[] = []
      for (const name of await files.list('documents')) {
        const home = `documents/${name}`
        try {
          if (!(await exists(home))) {
            // Being added just now, or never finished.
            if ((await count(`${home}/versions`)) > 0) unreadable.push(home)
            continue
          }
          const document = await readDocument(home)
          if ((await homeOf(document.documentId)) === home) {
            await count(`${home}/versions`)
            documents.push(document)
          } else unreadable.push(home)
        } catch (error) {
          if (
            !(error instanceof TrackerRefusalError) ||
            error.code === 'library_locked'
          ) {
            throw error
          }
          unreadable.push(home)
        }
      }
      return { documents, unreadable }
    },

    async findDocument(documentId) {
      const home = await homeOf(documentId)
      return (await exists(home)) ? readDocument(home) : null
    },

    async describeDocument(document) {
      const home = await homeOf(document.documentId)
      if (!(await exists(home))) throw notFound(document.documentId)
      const { documentId, title, fileExtension } = document
      await files.replace(
        `${home}/document.json`,
        encodeRecord(
          documentSchema.parse({ documentId, title, fileExtension }),
        ),
      )
    },

    async removeDocument(documentId) {
      const home = await homeOf(documentId)
      await noteDeletion(home)
      await files.remove(home)
    },

    addHistory,
  }
  keepIdentity(library, identity)
  return library
}
