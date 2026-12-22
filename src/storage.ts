import { sha256Hex } from './hash'
import type { Confirmation, LeftOutVersions, VersionLineage } from './schema'

export type VersionStoreErrorCode =
  'document_not_found' | 'version_not_found' | 'stale_base_version'

/** Metadata recorded for one immutable document version. */
export interface VersionMeta {
  readonly versionId: string
  readonly parentVersionId: string | null
  readonly contentHash: string
  readonly authorId: string
  readonly authorName: string
  readonly createdAt: string
  readonly reason: string | null
  readonly lineage?: VersionLineage
  readonly restoredFromVersionId?: string
  /**
   * Set where this copy of the history leaves out the versions just before
   * this one. `parentVersionId` then names one that is not here.
   */
  readonly leftOutBefore?: LeftOutVersions
  /** Not checked yet: see `checkConfirmations`. */
  readonly confirmation?: Confirmation
}

/** A version's metadata paired with its immutable document bytes. */
export interface VersionSnapshot {
  readonly meta: VersionMeta
  readonly bytes: Uint8Array
}

/** Input for appending a new version to a document's history. */
export interface SaveVersionInput {
  readonly documentId: string
  /**
   * The head version this save was prepared against. Initial saves pass
   * `null`; every later save must name the current head version so stale
   * writers are rejected instead of overwriting newer history.
   */
  readonly baseVersionId: string | null
  readonly bytes: Uint8Array
  readonly reason: string | null
  readonly lineage?: VersionLineage
  readonly authorId?: string
  readonly authorName?: string
}

/** Input for appending a restore of an earlier version as a new head. */
export interface RestoreVersionInput {
  readonly documentId: string
  readonly targetVersionId: string
  readonly reason: string | null
  readonly authorId?: string
  readonly authorName?: string
  /**
   * The latest version this restore was prepared against. When provided, a
   * restore is rejected if newer history exists so concurrent restores cannot
   * silently overwrite each other.
   */
  readonly expectedBaseVersionId?: string
}

/**
 * Append-only persistence contract that hosts implement.
 */
export interface VersionStore {
  loadVersion(documentId: string, versionId?: string): Promise<VersionSnapshot>
  saveVersion(input: SaveVersionInput): Promise<VersionMeta>
  listVersions(documentId: string): Promise<readonly VersionMeta[]>
  restoreVersion(input: RestoreVersionInput): Promise<VersionMeta>
}

/** Typed storage failure that the tracker maps to a refusal. */
export class VersionStoreError extends Error {
  readonly code: VersionStoreErrorCode

  constructor(code: VersionStoreErrorCode, message: string) {
    super(message)
    this.name = 'VersionStoreError'
    this.code = code
  }
}

/** Shape shared by `VersionStoreError` and compatible host persistence errors. */
export interface VersionStoreErrorLike extends Error {
  readonly code: VersionStoreErrorCode
}

const VERSION_STORE_ERROR_CODES: ReadonlySet<string> = new Set([
  'document_not_found',
  'version_not_found',
  'stale_base_version',
])

/**
 * Recognises a tracker `VersionStoreError` or any `Error` carrying one of the
 * tracker's storage error codes, so that hosts need not
 * import this class.
 */
export function isVersionStoreErrorLike(
  error: unknown,
): error is VersionStoreErrorLike {
  if (error instanceof VersionStoreError) return true
  if (!(error instanceof Error)) return false
  const code: unknown = (error as { readonly code?: unknown }).code
  return typeof code === 'string' && VERSION_STORE_ERROR_CODES.has(code)
}

export interface InMemoryVersionStoreOptions {
  readonly authorId?: string
  readonly authorName?: string
  readonly now?: () => string
  readonly hashBytes?: (bytes: Uint8Array) => Promise<string> | string
  readonly nextVersionId?: (documentId: string, versionNumber: number) => string
  /** Documents it already holds, each with its versions oldest first. */
  readonly histories?: readonly {
    readonly documentId: string
    readonly versions: readonly VersionSnapshot[]
  }[]
}

const DEFAULT_AUTHOR_ID = 'local-user'
const DEFAULT_AUTHOR_NAME = 'Local user'

interface StoredVersion {
  readonly meta: VersionMeta
  readonly bytes: Uint8Array
}

interface StoredHistory {
  readonly versions: Map<string, StoredVersion>
  headVersionId: string
  nextVersionNumber: number
}

function cloneMeta(meta: VersionMeta): VersionMeta {
  return structuredClone(meta)
}

/**
 * In-memory version store for deterministic round-trip, history and conflict
 * tests. History is append-only: saving or restoring never mutates or removes
 * prior versions, and callers only ever receive defensive copies of metadata
 * and document bytes.
 */
export function createInMemoryVersionStore(
  options: InMemoryVersionStoreOptions = {},
): VersionStore {
  const defaultAuthorId = options.authorId ?? DEFAULT_AUTHOR_ID
  const defaultAuthorName = options.authorName ?? DEFAULT_AUTHOR_NAME
  const now = options.now ?? (() => new Date().toISOString())
  const hashBytes = options.hashBytes ?? sha256Hex
  const nextVersionId =
    options.nextVersionId ??
    ((_documentId: string, versionNumber: number) => `ver_${versionNumber}`)
  const documents = new Map<string, StoredHistory>()
  for (const { documentId, versions } of options.histories ?? []) {
    const latest = versions.at(-1)
    if (!latest) continue
    documents.set(documentId, {
      versions: new Map(
        versions.map(({ meta, bytes }) => [
          meta.versionId,
          { meta: cloneMeta(meta), bytes: new Uint8Array(bytes) },
        ]),
      ),
      headVersionId: latest.meta.versionId,
      nextVersionNumber: versions.length + 1,
    })
  }

  function requireDocument(documentId: string): StoredHistory {
    const document = documents.get(documentId)
    if (!document) {
      throw new VersionStoreError(
        'document_not_found',
        `Document ${documentId} has no saved versions.`,
      )
    }
    return document
  }

  function requireVersion(
    document: StoredHistory,
    documentId: string,
    versionId: string,
  ): StoredVersion {
    const version = document.versions.get(versionId)
    if (!version) {
      throw new VersionStoreError(
        'version_not_found',
        `Version ${versionId} was not found for document ${documentId}.`,
      )
    }
    return version
  }

  function buildVersion(
    document: StoredHistory,
    documentId: string,
    input: {
      readonly parentVersionId: string | null
      readonly bytes: Uint8Array
      readonly contentHash: string
      readonly reason: string | null
      readonly lineage?: VersionLineage
      readonly restoredFromVersionId?: string
      readonly authorId?: string
      readonly authorName?: string
    },
  ): StoredVersion {
    const versionNumber = document.nextVersionNumber
    const meta: VersionMeta = {
      versionId: nextVersionId(documentId, versionNumber),
      parentVersionId: input.parentVersionId,
      contentHash: input.contentHash,
      authorId: input.authorId ?? defaultAuthorId,
      authorName: input.authorName ?? defaultAuthorName,
      createdAt: now(),
      reason: input.reason,
      ...(input.lineage === undefined ? {} : { lineage: input.lineage }),
      ...(input.restoredFromVersionId === undefined
        ? {}
        : { restoredFromVersionId: input.restoredFromVersionId }),
    }
    if (document.versions.has(meta.versionId)) {
      throw new Error(
        `Version id ${meta.versionId} already exists for document ${documentId}.`,
      )
    }
    return { meta, bytes: input.bytes }
  }

  return {
    async loadVersion(documentId, versionId) {
      const document = requireDocument(documentId)
      const resolvedVersionId = versionId ?? document.headVersionId
      const version = requireVersion(document, documentId, resolvedVersionId)
      return {
        meta: cloneMeta(version.meta),
        bytes: new Uint8Array(version.bytes),
      }
    },

    async saveVersion(input) {
      // Copy before any await so caller mutation cannot race the save.
      const bytes = new Uint8Array(input.bytes)
      const lineage =
        input.lineage === undefined ? undefined : structuredClone(input.lineage)
      const contentHash = await hashBytes(new Uint8Array(bytes))
      const existing = documents.get(input.documentId)

      if (!existing) {
        if (input.baseVersionId !== null) {
          throw new VersionStoreError(
            'document_not_found',
            `Document ${input.documentId} does not exist; initial saves must pass a null baseVersionId.`,
          )
        }
        const document: StoredHistory = {
          versions: new Map(),
          headVersionId: '',
          nextVersionNumber: 1,
        }
        const version = buildVersion(document, input.documentId, {
          parentVersionId: null,
          bytes,
          contentHash,
          reason: input.reason,
          lineage,
          authorId: input.authorId,
          authorName: input.authorName,
        })
        document.versions.set(version.meta.versionId, version)
        document.headVersionId = version.meta.versionId
        document.nextVersionNumber += 1
        documents.set(input.documentId, document)
        return cloneMeta(version.meta)
      }

      if (input.baseVersionId !== existing.headVersionId) {
        throw new VersionStoreError(
          'stale_base_version',
          `Save for document ${input.documentId} expected base version ${String(input.baseVersionId)} but the current head is ${existing.headVersionId}.`,
        )
      }

      const version = buildVersion(existing, input.documentId, {
        parentVersionId: existing.headVersionId,
        bytes,
        contentHash,
        reason: input.reason,
        lineage,
        authorId: input.authorId,
        authorName: input.authorName,
      })
      existing.versions.set(version.meta.versionId, version)
      existing.headVersionId = version.meta.versionId
      existing.nextVersionNumber += 1
      return cloneMeta(version.meta)
    },

    async listVersions(documentId) {
      const document = requireDocument(documentId)
      return [...document.versions.values()].map((version) =>
        cloneMeta(version.meta),
      )
    },

    async restoreVersion(input) {
      const document = requireDocument(input.documentId)
      if (
        input.expectedBaseVersionId !== undefined &&
        input.expectedBaseVersionId !== document.headVersionId
      ) {
        throw new VersionStoreError(
          'stale_base_version',
          `Restore for document ${input.documentId} expected base version ${input.expectedBaseVersionId} but the latest version is ${document.headVersionId}.`,
        )
      }
      const target = requireVersion(
        document,
        input.documentId,
        input.targetVersionId,
      )
      const version = buildVersion(document, input.documentId, {
        parentVersionId: document.headVersionId,
        bytes: new Uint8Array(target.bytes),
        contentHash: target.meta.contentHash,
        reason: input.reason,
        restoredFromVersionId: input.targetVersionId,
        authorId: input.authorId,
        authorName: input.authorName,
      })
      document.versions.set(version.meta.versionId, version)
      document.headVersionId = version.meta.versionId
      document.nextVersionNumber += 1
      return cloneMeta(version.meta)
    },
  }
}
