import { TrackerRefusalError } from './errors'
import {
  DocumentFormatError,
  type DocumentFormat,
  type TrackedDocument,
} from './model'
import type { VersionSnapshot } from './storage'

export async function readSnapshotDocument(
  snapshot: VersionSnapshot,
  format: DocumentFormat,
): Promise<TrackedDocument> {
  try {
    return await format.read(snapshot.bytes)
  } catch (error) {
    if (error instanceof DocumentFormatError) {
      throw new TrackerRefusalError(
        'invalid_package',
        `Version ${snapshot.meta.versionId} could not be parsed as a document package.`,
        { versionId: snapshot.meta.versionId },
      )
    }
    throw error
  }
}
