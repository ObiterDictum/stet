import type { DocumentVersionLineage } from '@scribo/contracts'
import {
  DocumentPersistenceError,
  type DocumentPersistenceAdapter,
} from '@scribo/core'

import type { VersionLineage } from '../../schema'
import {
  VersionStoreError,
  type RestoreVersionInput,
  type SaveVersionInput,
  type VersionMeta,
  type VersionSnapshot,
  type VersionStore,
} from '../../storage'

function translateError(error: unknown): never {
  if (error instanceof DocumentPersistenceError) {
    throw new VersionStoreError(error.code, error.message)
  }
  throw error
}

/**
 * Restores Scribo's full lineage type at the integration seam. The tracker
 * lineage is a structural subset of Scribo's and passes through unchanged.
 */
export function toScriboLineage(
  lineage: VersionLineage,
): DocumentVersionLineage {
  return lineage as DocumentVersionLineage
}

/**
 * Adapts Scribo's `DocumentPersistenceAdapter` to the tracker-owned
 * `VersionStore` seam. Values pass through unchanged; Scribo persistence
 * failures are converted to `VersionStoreError`.
 */
export function fromScriboPersistence(
  adapter: DocumentPersistenceAdapter,
): VersionStore {
  return {
    async loadVersion(
      documentId: string,
      versionId?: string,
    ): Promise<VersionSnapshot> {
      try {
        return await adapter.loadVersion(documentId, versionId)
      } catch (error) {
        translateError(error)
      }
    },

    async saveVersion(input: SaveVersionInput): Promise<VersionMeta> {
      try {
        return await adapter.saveVersion({
          documentId: input.documentId,
          baseVersionId: input.baseVersionId,
          bytes: input.bytes,
          reason: input.reason,
          ...(input.lineage === undefined
            ? {}
            : { lineage: toScriboLineage(input.lineage) }),
          ...(input.authorId === undefined ? {} : { authorId: input.authorId }),
          ...(input.authorName === undefined
            ? {}
            : { authorName: input.authorName }),
        })
      } catch (error) {
        translateError(error)
      }
    },

    async listVersions(documentId: string): Promise<readonly VersionMeta[]> {
      try {
        return await adapter.listVersions(documentId)
      } catch (error) {
        translateError(error)
      }
    },

    async restoreVersion(input: RestoreVersionInput): Promise<VersionMeta> {
      try {
        return await adapter.restoreVersion({
          documentId: input.documentId,
          targetVersionId: input.targetVersionId,
          reason: input.reason,
          ...(input.authorId === undefined ? {} : { authorId: input.authorId }),
          ...(input.authorName === undefined
            ? {}
            : { authorName: input.authorName }),
          ...(input.expectedBaseVersionId === undefined
            ? {}
            : { expectedBaseVersionId: input.expectedBaseVersionId }),
        })
      } catch (error) {
        translateError(error)
      }
    },
  }
}
