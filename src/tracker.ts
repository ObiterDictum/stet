import {
  verifyAnchorLocator,
  verifyVersionAnchor,
  type AnchorVerificationResult,
} from './anchors'
import {
  blameVersionChain,
  type BlameOptions,
  type DocumentBlame,
  type ParagraphBlame,
  type SentenceBlame,
} from './blame'
import {
  assertValidVersionChain,
  getVersionAncestry,
  verifySnapshotIntegrity,
  verifyVersionChain,
  type VersionChainReport,
} from './chain'
import {
  compareVersionSnapshots,
  type CompareVersionsOptions,
  type VersionComparison,
} from './compare'
import { toTrackerRefusalError, TrackerRefusalError } from './errors'
import { docxFormat } from './formats/docx/format'
import {
  DocumentFormatError,
  type DocumentFormat,
  type TrackedDocument,
} from './model'
import type { TrackerRefusal, VersionAnchor, VersionLineage } from './schema'
import type {
  RestoreVersionInput,
  SaveVersionInput,
  VersionMeta,
  VersionSnapshot,
  VersionStore,
} from './storage'

export type HistoryListing = {
  readonly documentId: string
  readonly versions: readonly VersionMeta[]
  readonly rootVersionId: string | null
  readonly latestVersionId: string | null
  readonly isValid: boolean
  readonly issues: readonly TrackerRefusal[]
  readonly report: VersionChainReport
}

export type SaveTrackedVersionInput = {
  readonly documentId: string
  readonly baseVersionId: string | null
  readonly bytes: Uint8Array
  readonly reason: string | null
  readonly lineage?: VersionLineage
  readonly authorId?: string
  readonly authorName?: string
}

export type RestoreTrackedVersionInput = {
  readonly documentId: string
  readonly targetVersionId: string
  readonly reason: string | null
  readonly authorId?: string
  readonly authorName?: string
  readonly expectedBaseVersionId?: string
  readonly refuseIfIdentical?: boolean
  readonly refuseIdenticalContent?: boolean
}

export type RestoreResult = {
  readonly meta: VersionMeta
  readonly targetVersionId: string
  readonly restoredFromVersionId: string
  readonly previousLatestVersionId: string | null
  readonly identical: boolean
  readonly identicalContent: boolean
}

export type HistoryTrackerOptions = {
  readonly format?: DocumentFormat
}

export interface DocumentHistoryTracker {
  listHistory(documentId: string): Promise<HistoryListing>
  getAncestry(
    documentId: string,
    versionId?: string,
  ): Promise<readonly VersionMeta[]>
  loadVerifiedVersion(
    documentId: string,
    versionId?: string,
  ): Promise<VersionSnapshot>
  saveVersion(input: SaveTrackedVersionInput): Promise<VersionMeta>
  restoreVersion(input: RestoreTrackedVersionInput): Promise<RestoreResult>
  compareVersions(
    documentId: string,
    fromVersionId: string,
    toVersionId: string,
    options?: CompareVersionsOptions,
  ): Promise<VersionComparison>
  blameVersion(
    documentId: string,
    versionId?: string,
    options?: BlameOptions,
  ): Promise<DocumentBlame>
  blameParagraph(
    documentId: string,
    versionId: string | undefined,
    paragraphId: string,
    options?: BlameOptions,
  ): Promise<ParagraphBlame>
  blameSentence(
    documentId: string,
    versionId: string | undefined,
    paragraphId: string,
    sentenceIndex: number,
    options?: BlameOptions,
  ): Promise<SentenceBlame>
  verifyAnchor(
    anchor: VersionAnchor,
    options?: { readonly documentId?: string },
  ): Promise<AnchorVerificationResult>
}

function throwInvalidChain(report: VersionChainReport): void {
  if (report.isValid) return
  const first = report.issues[0]
  if (first) throw new TrackerRefusalError(first)
  throw new TrackerRefusalError(
    'invalid_lineage',
    'The document version history is invalid.',
  )
}

async function loadSnapshot(
  store: VersionStore,
  documentId: string,
  versionId?: string,
): Promise<VersionSnapshot> {
  try {
    return await store.loadVersion(documentId, versionId)
  } catch (error) {
    throw toTrackerRefusalError(
      error,
      versionId === undefined ? undefined : { versionId },
    )
  }
}

async function loadStoreVersions(
  store: VersionStore,
  documentId: string,
): Promise<readonly VersionMeta[]> {
  try {
    return await store.listVersions(documentId)
  } catch (error) {
    throw toTrackerRefusalError(error)
  }
}

export function createHistoryTracker(
  store: VersionStore,
  options: HistoryTrackerOptions = {},
): DocumentHistoryTracker {
  const format = options.format ?? docxFormat
  async function listHistory(documentId: string): Promise<HistoryListing> {
    const rawVersions = await loadStoreVersions(store, documentId)
    const report = verifyVersionChain(rawVersions)
    return {
      documentId,
      versions: report.ordered,
      rootVersionId: report.rootVersionId,
      latestVersionId: report.latestVersionId,
      isValid: report.isValid,
      issues: report.issues,
      report,
    }
  }

  async function getAncestry(
    documentId: string,
    versionId?: string,
  ): Promise<readonly VersionMeta[]> {
    const listing = await listHistory(documentId)
    throwInvalidChain(listing.report)
    const targetVersionId = versionId ?? listing.latestVersionId
    if (targetVersionId === null) {
      throw new TrackerRefusalError(
        'version_not_found',
        `Document ${documentId} has no saved versions.`,
      )
    }
    return getVersionAncestry(listing.versions, targetVersionId)
  }

  async function loadVerifiedVersion(
    documentId: string,
    versionId?: string,
  ): Promise<VersionSnapshot> {
    const listing = await listHistory(documentId)
    throwInvalidChain(listing.report)
    const resolvedVersionId = versionId ?? listing.latestVersionId
    if (resolvedVersionId === null) {
      throw new TrackerRefusalError(
        'version_not_found',
        `Document ${documentId} has no saved versions.`,
      )
    }
    const expectedMeta = listing.versions.find(
      (version) => version.versionId === resolvedVersionId,
    )
    if (!expectedMeta) {
      throw new TrackerRefusalError(
        'version_not_found',
        `Version ${resolvedVersionId} was not found in the document history.`,
        { versionId: resolvedVersionId },
      )
    }
    const snapshot = await loadSnapshot(store, documentId, resolvedVersionId)
    if (snapshot.meta.versionId !== expectedMeta.versionId) {
      throw new TrackerRefusalError(
        'integrity_mismatch',
        `Loaded version ${snapshot.meta.versionId} does not match requested version ${resolvedVersionId}.`,
        { versionId: resolvedVersionId },
      )
    }
    if (snapshot.meta.contentHash !== expectedMeta.contentHash) {
      throw new TrackerRefusalError(
        'integrity_mismatch',
        `Loaded version ${snapshot.meta.versionId} does not match its recorded chain metadata.`,
        { versionId: snapshot.meta.versionId },
      )
    }
    const metaWithDocument = snapshot.meta as VersionMeta & {
      readonly documentId?: unknown
    }
    if (
      typeof metaWithDocument.documentId === 'string' &&
      metaWithDocument.documentId !== documentId
    ) {
      throw new TrackerRefusalError(
        'integrity_mismatch',
        `Loaded version ${snapshot.meta.versionId} belongs to a different document.`,
        { versionId: snapshot.meta.versionId },
      )
    }
    await verifySnapshotIntegrity(snapshot)
    return snapshot
  }

  async function saveVersion(
    input: SaveTrackedVersionInput,
  ): Promise<VersionMeta> {
    if (
      input.lineage !== undefined &&
      input.lineage.baseVersionId !== input.baseVersionId
    ) {
      throw new TrackerRefusalError(
        'invalid_lineage',
        `Version lineage base ${input.lineage.baseVersionId} does not match the requested base ${String(input.baseVersionId)}.`,
      )
    }
    const storeInput: SaveVersionInput = {
      documentId: input.documentId,
      baseVersionId: input.baseVersionId,
      bytes: input.bytes,
      reason: input.reason,
      ...(input.lineage === undefined ? {} : { lineage: input.lineage }),
      ...(input.authorId === undefined ? {} : { authorId: input.authorId }),
      ...(input.authorName === undefined
        ? {}
        : { authorName: input.authorName }),
    }
    try {
      return await store.saveVersion(storeInput)
    } catch (error) {
      throw toTrackerRefusalError(error)
    }
  }

  async function restoreVersion(
    input: RestoreTrackedVersionInput,
  ): Promise<RestoreResult> {
    const listing = await listHistory(input.documentId)
    throwInvalidChain(listing.report)

    const targetMeta = listing.versions.find(
      (version) => version.versionId === input.targetVersionId,
    )
    if (!targetMeta) {
      throw new TrackerRefusalError(
        'version_not_found',
        `Version ${input.targetVersionId} was not found for document ${input.documentId}.`,
        { versionId: input.targetVersionId },
      )
    }

    if (
      input.expectedBaseVersionId !== undefined &&
      input.expectedBaseVersionId !== listing.latestVersionId
    ) {
      throw new TrackerRefusalError(
        'stale_base_version',
        `Restore expected base version ${input.expectedBaseVersionId} but the latest version is ${String(listing.latestVersionId)}.`,
        { versionId: input.expectedBaseVersionId },
      )
    }

    const targetSnapshot = await loadSnapshot(
      store,
      input.documentId,
      input.targetVersionId,
    )
    if (
      targetSnapshot.meta.versionId !== targetMeta.versionId ||
      targetSnapshot.meta.contentHash !== targetMeta.contentHash
    ) {
      throw new TrackerRefusalError(
        'integrity_mismatch',
        `Loaded version ${input.targetVersionId} does not match its recorded metadata.`,
        { versionId: input.targetVersionId },
      )
    }
    await verifySnapshotIntegrity(targetSnapshot)

    const latestVersion = listing.versions.find(
      (version) => version.versionId === listing.latestVersionId,
    )
    const identical =
      latestVersion !== undefined &&
      latestVersion.contentHash === targetMeta.contentHash
    if (
      identical &&
      (input.refuseIfIdentical === true ||
        input.refuseIdenticalContent === true)
    ) {
      throw new TrackerRefusalError(
        'identical_content',
        `Version ${input.targetVersionId} already has identical content to the latest version ${String(latestVersion?.versionId)}.`,
        { versionId: input.targetVersionId },
      )
    }

    const restoreInput: RestoreVersionInput = {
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
    }
    let meta: VersionMeta
    try {
      meta = await store.restoreVersion(restoreInput)
    } catch (error) {
      throw toTrackerRefusalError(error)
    }
    if (
      listing.versions.some((version) => version.versionId === meta.versionId)
    ) {
      throw new TrackerRefusalError(
        'version_id_conflict',
        `Restored version reused version id ${meta.versionId}.`,
        { versionId: meta.versionId },
      )
    }
    if (meta.parentVersionId !== listing.latestVersionId) {
      throw new TrackerRefusalError(
        'invalid_lineage',
        `Restored version ${meta.versionId} does not name the latest version ${String(listing.latestVersionId)} as its parent.`,
        { versionId: meta.versionId },
      )
    }
    if (meta.contentHash !== targetMeta.contentHash) {
      throw new TrackerRefusalError(
        'integrity_mismatch',
        `Restored version ${meta.versionId} does not match the target content hash.`,
        { versionId: meta.versionId },
      )
    }
    if (meta.restoredFromVersionId !== input.targetVersionId) {
      throw new TrackerRefusalError(
        'invalid_lineage',
        `Restored version ${meta.versionId} does not name target version ${input.targetVersionId} as its restore origin.`,
        { versionId: meta.versionId },
      )
    }
    return {
      meta,
      targetVersionId: input.targetVersionId,
      restoredFromVersionId: input.targetVersionId,
      previousLatestVersionId: listing.latestVersionId,
      identical,
      identicalContent: identical,
    }
  }

  async function compareVersions(
    documentId: string,
    fromVersionId: string,
    toVersionId: string,
    options?: CompareVersionsOptions,
  ): Promise<VersionComparison> {
    const versions = await loadStoreVersions(store, documentId)
    assertValidVersionChain(versions)
    const fromSnapshot = await loadVerifiedVersion(documentId, fromVersionId)
    const toSnapshot = await loadVerifiedVersion(documentId, toVersionId)
    return compareVersionSnapshots(fromSnapshot, toSnapshot, {
      ...options,
      format: options?.format ?? format,
    })
  }

  async function blameVersion(
    documentId: string,
    versionId?: string,
    options?: BlameOptions,
  ): Promise<DocumentBlame> {
    const listing = await listHistory(documentId)
    throwInvalidChain(listing.report)
    const targetVersionId = versionId ?? listing.latestVersionId
    if (targetVersionId === null) {
      return blameVersionChain([], {
        ...options,
        format: options?.format ?? format,
      })
    }
    const ancestry = getVersionAncestry(listing.versions, targetVersionId)
    const snapshots: VersionSnapshot[] = []
    for (const meta of ancestry) {
      const snapshot = await loadSnapshot(store, documentId, meta.versionId)
      if (
        snapshot.meta.versionId !== meta.versionId ||
        snapshot.meta.contentHash !== meta.contentHash
      ) {
        throw new TrackerRefusalError(
          'integrity_mismatch',
          `Loaded version ${meta.versionId} does not match its recorded metadata.`,
          { versionId: meta.versionId },
        )
      }
      snapshots.push(snapshot)
    }
    return blameVersionChain(snapshots, {
      ...options,
      format: options?.format ?? format,
    })
  }

  async function blameParagraph(
    documentId: string,
    versionId: string | undefined,
    paragraphId: string,
    options?: BlameOptions,
  ): Promise<ParagraphBlame> {
    const blame = await blameVersion(documentId, versionId, options)
    const paragraph = blame.paragraphs.find(
      (candidate) => candidate.paragraphId === paragraphId,
    )
    if (!paragraph) {
      const refusalVersionId = versionId ?? blame.latestVersionId ?? undefined
      throw new TrackerRefusalError(
        'unresolvable_identity',
        `Paragraph ${paragraphId} was not found in the blamed version.`,
        {
          ...(refusalVersionId === undefined
            ? {}
            : { versionId: refusalVersionId }),
          paragraphId,
        },
      )
    }
    return paragraph
  }

  async function blameSentence(
    documentId: string,
    versionId: string | undefined,
    paragraphId: string,
    sentenceIndex: number,
    options?: BlameOptions,
  ): Promise<SentenceBlame> {
    const paragraph = await blameParagraph(
      documentId,
      versionId,
      paragraphId,
      options,
    )
    const sentence = paragraph.sentences.find(
      (candidate) => candidate.sentenceIndex === sentenceIndex,
    )
    if (!sentence) {
      throw new TrackerRefusalError(
        'unresolvable_identity',
        `Sentence ${sentenceIndex} was not found in paragraph ${paragraphId}.`,
        {
          ...(paragraph.versionId === null
            ? {}
            : { versionId: paragraph.versionId }),
          paragraphId,
        },
      )
    }
    return sentence
  }

  async function verifyAnchor(
    anchor: VersionAnchor,
    options?: { readonly documentId?: string },
  ): Promise<AnchorVerificationResult> {
    let versions: readonly VersionMeta[]
    try {
      versions = await store.listVersions(anchor.documentId)
    } catch (error) {
      const mapped =
        error instanceof TrackerRefusalError
          ? error
          : toTrackerRefusalError(error, { versionId: anchor.versionId })
      return { valid: false, refusal: mapped.refusal }
    }
    const verified = verifyVersionAnchor(anchor, versions, options)
    if (!verified.valid) return verified

    let snapshot: VersionSnapshot
    try {
      snapshot = await loadVerifiedVersion(anchor.documentId, anchor.versionId)
    } catch (error) {
      if (error instanceof TrackerRefusalError) {
        return { valid: false, refusal: error.refusal }
      }
      throw error
    }

    if (anchor.locator !== undefined) {
      let document: TrackedDocument
      try {
        document = await format.read(snapshot.bytes)
      } catch (error) {
        if (error instanceof DocumentFormatError) {
          return {
            valid: false,
            refusal: new TrackerRefusalError(
              'invalid_package',
              `Version ${anchor.versionId} could not be parsed as a document package.`,
              { versionId: anchor.versionId },
            ).refusal,
          }
        }
        throw error
      }
      const locatorRefusal = verifyAnchorLocator(
        document,
        anchor.locator,
        anchor.versionId,
      )
      if (locatorRefusal !== null) {
        return { valid: false, refusal: locatorRefusal }
      }
    }

    return { valid: true, meta: verified.meta }
  }

  return {
    listHistory,
    getAncestry,
    loadVerifiedVersion,
    saveVersion,
    restoreVersion,
    compareVersions,
    blameVersion,
    blameParagraph,
    blameSentence,
    verifyAnchor,
  }
}
