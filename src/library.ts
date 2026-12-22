import { z } from 'zod'

import { orderVerifiedSnapshots } from './chain'
import type { DraftStore, SeparateDraft } from './drafts'
import { TrackerRefusalError } from './errors'
import { sha256Hex } from './hash'
import type { DocumentHistory } from './history-file'
import type { MilestoneStore } from './milestones'
import {
  documentVersionMetaSchema,
  milestoneSchema,
  separateDraftSchema,
  type Milestone,
} from './schema'
import {
  VersionStoreError,
  type VersionMeta,
  type VersionSnapshot,
  type VersionStore,
} from './storage'

/** Whoever is using a library, to be named as the author of what they save. */
export type Person = {
  /** Stays the same when the name changes. */
  readonly id: string
  readonly name: string
}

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
  listDocuments(): Promise<LibraryListing>
  /** `null` if the library does not have it. */
  findDocument(documentId: string): Promise<LibraryDocument | null>
  /** Names a document that has been saved. */
  describeDocument(document: LibraryDocument): Promise<void>
  /** Forgets a document with all its versions. */
  removeDocument(documentId: string): Promise<void>
  /** Adds a document that the library does not have, with its whole history. */
  addHistory(history: DocumentHistory): Promise<void>
  /** Nobody, until they have said who they are. */
  currentPerson(): Promise<Person | null>
}

/** The little a library needs of wherever it is kept. Paths use `/`. */
export interface LibraryFiles {
  /** `null` if there is no such file. */
  read(path: string): Promise<Uint8Array | null>
  /** The names in a folder. None if there is no such folder. */
  list(folder: string): Promise<readonly string[]>
  /**
   * Adds a file, or returns `false` if there is one already. Of several at
   * once only one may succeed, and nobody may ever see half of the file.
   */
  create(path: string, content: Uint8Array): Promise<boolean>
  /** Adds or replaces a file. Nobody may ever see half of it. */
  replace(path: string, content: Uint8Array): Promise<void>
  /** Removes a folder and all it holds, if it is there. */
  remove(folder: string): Promise<void>
}

export type LibraryOptions = {
  readonly now?: () => string
  readonly nextVersionId?: () => string
}

export type OwnLibrary = DocumentLibrary & {
  /** Says who is using the library, or changes their name. */
  setPersonName(name: string): Promise<Person>
}

const LIBRARY_FORMAT = 'stet-library'
const LIBRARY_VERSION = 1
const NUMBERED = /^([1-9]\d*)\.json$/

const librarySchema = z.object({
  format: z.literal(LIBRARY_FORMAT),
  formatVersion: z.number().int().positive(),
})
const documentSchema = z
  .object({
    documentId: z.string().min(1).max(255),
    title: z.string().max(1_000),
    fileExtension: z.string().regex(/^[a-z0-9]{0,16}$/),
  })
  .strict()
const personSchema = z
  .object({
    id: z.string().min(1).max(255),
    name: z.string().trim().min(1).max(1_000),
  })
  .strict()

const encode = (value: unknown) =>
  new TextEncoder().encode(`${JSON.stringify(value, null, 2)}\n`)

function damaged(path: string): TrackerRefusalError {
  return new TrackerRefusalError(
    'integrity_mismatch',
    `${path} in the library is missing or damaged.`,
  )
}

/** Keeps files in memory, for trying things out and for tests. */
export function createMemoryFiles(): LibraryFiles {
  const files = new Map<string, Uint8Array>()
  return {
    async read(path) {
      const content = files.get(path)
      return content ? new Uint8Array(content) : null
    },
    async list(folder) {
      const names = [...files.keys()]
        .filter((path) => path.startsWith(`${folder}/`))
        .map((path) => path.slice(folder.length + 1).split('/')[0]!)
      return [...new Set(names)]
    },
    async create(path, content) {
      if (files.has(path)) return false
      files.set(path, new Uint8Array(content))
      return true
    },
    async replace(path, content) {
      files.set(path, new Uint8Array(content))
    },
    async remove(folder) {
      for (const path of files.keys()) {
        if (path.startsWith(`${folder}/`)) files.delete(path)
      }
    },
  }
}

/** Opens the library kept in these files, or starts one. */
export async function openLibrary(
  files: LibraryFiles,
  options: LibraryOptions = {},
): Promise<OwnLibrary> {
  const now = options.now ?? (() => new Date().toISOString())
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

  await files.create(
    'library.json',
    encode({ format: LIBRARY_FORMAT, formatVersion: LIBRARY_VERSION }),
  )
  const about = await readJson('library.json', librarySchema)
  if ((about?.formatVersion ?? 0) > LIBRARY_VERSION) {
    throw new TrackerRefusalError('newer_library')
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
    const person = isNamed ? null : await currentPerson()
    const meta: VersionMeta = {
      versionId: nextVersionId(),
      parentVersionId: latest,
      contentHash,
      authorId: input.authorId ?? person?.id ?? 'local-user',
      authorName: input.authorName ?? person?.name ?? 'Local user',
      createdAt: now(),
      reason: input.reason,
      ...(input.lineage === undefined ? {} : { lineage: input.lineage }),
      ...(input.restoredFromVersionId === undefined
        ? {}
        : { restoredFromVersionId: input.restoredFromVersionId }),
    }
    const record = encode(documentVersionMetaSchema.parse(meta))
    await keepContent(home, contentHash, bytes)
    if (isNew) {
      await files.create(
        `${home}/document.json`,
        encode({ documentId, title: '', fileExtension: '' }),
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
    async addMilestone(milestone) {
      const home = await homeOf(milestone.documentId)
      if (!(await exists(home))) throw notFound(milestone.documentId)
      const folder = `${home}/milestones`
      const record = encode(milestoneSchema.parse(milestone))
      let number = (await count(folder)) + 1
      while (!(await files.create(`${folder}/${String(number)}.json`, record)))
        number += 1
      return structuredClone(milestone)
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
        encode(separateDraftSchema.parse(draft)),
      )
    },
  }

  async function currentPerson(): Promise<Person | null> {
    return readJson('person.json', personSchema)
  }

  return {
    store,
    milestones,
    drafts,
    currentPerson,

    async setPersonName(name) {
      const { id } = (await currentPerson()) ?? {
        id: `person_${globalThis.crypto.randomUUID()}`,
      }
      const person = personSchema.parse({ id, name })
      await files.replace('person.json', encode(person))
      return person
    },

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
          if (!(error instanceof TrackerRefusalError)) throw error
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
        encode(documentSchema.parse({ documentId, title, fileExtension })),
      )
    },

    async removeDocument(documentId) {
      await files.remove(await homeOf(documentId))
    },

    async addHistory(history) {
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
        encode(documentVersionMetaSchema.parse(meta)),
      )

      await clearUnfinished(home)
      await files.replace(`${home}/document.json`, encode(about))
      if (history.draftOf) {
        await files.replace(
          `${home}/draft.json`,
          encode(separateDraftSchema.parse(history.draftOf)),
        )
      }
      for (const [index, milestone] of marks.entries()) {
        await files.replace(
          `${home}/milestones/${String(index + 1)}.json`,
          encode(milestone),
        )
      }
      // The first version last, as the document is not there until it is.
      for (let index = versions.length - 1; index >= 0; index -= 1) {
        const { meta, bytes } = versions[index]!
        await keepContent(home, meta.contentHash, bytes)
        const path = `${home}/versions/${String(index + 1)}.json`
        if (!(await files.create(path, records[index]!))) throw taken()
      }
    },
  }
}
