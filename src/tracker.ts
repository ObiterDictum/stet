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
  followInVersionChain,
  traceVersionChain,
  type FollowedParagraph,
  type ParagraphTrace,
  type TraceOptions,
} from './paragraph-trace'
import {
  compareVersionSnapshots,
  type CompareVersionsOptions,
  type VersionComparison,
} from './compare'
import { toTrackerRefusalError, TrackerRefusalError } from './errors'
import { sha256Hex } from './hash'
import type { MilestoneStore } from './milestones'
import {
  alignDrafts,
  withDeltas,
  type CombineDraftInput,
  type CombinedDraft,
} from './combine-drafts'
import type {
  CombinedSeparateDraft,
  CombineSeparateDraftInput,
  DraftStore,
  SaveCombinedDraftInput,
  SeparateDraft,
  StartDraftInput,
  StartedDraft,
} from './drafts'
import {
  findDraftBase,
  readDocumentViews,
  reviewAgainstVersions,
  type ReturnedDraftBase,
  type ReturnedDraftReview,
  type ReviewableVersion,
  type ReviewReturnedDraftInput,
} from './returned-draft'
import {
  DocumentFormatError,
  type DocumentFormat,
  type TrackedDocument,
} from './model'
import {
  computeHistoryDigest,
  parseHistoryReceipt,
  verifyReceiptAgainstVersions,
} from './receipts'
import {
  historyReceiptSchema,
  milestoneSchema,
  type HistoryReceipt,
  type Milestone,
  type TrackerRefusal,
  type VersionAnchor,
  type VersionLineage,
} from './schema'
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
  readonly milestones: readonly Milestone[]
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

export type AddMilestoneInput = {
  readonly documentId: string
  readonly versionId?: string
  readonly label: string
  readonly note?: string | null
  readonly final?: boolean
  readonly authorId?: string
  readonly authorName?: string
}

export type FollowParagraphInput = {
  readonly documentId: string
  readonly versionId: string
  readonly paragraphId: string
  /** Needed only where two parts of the document use the same paragraph id. */
  readonly storyPartName?: string
  readonly toVersionId?: string
}

export type HistoryReceiptVerificationResult =
  | { readonly valid: true }
  | { readonly valid: false; readonly refusal: TrackerRefusal }

export type HistoryTrackerOptions = {
  /** How to read the documents it keeps, such as `docxFormat`. */
  readonly format: DocumentFormat
  readonly milestones?: MilestoneStore
  readonly drafts?: DraftStore
  readonly now?: () => string
  readonly nextMilestoneId?: () => string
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
  /** Gives each paragraph of a version the identity it has in every version. */
  traceParagraphs(
    documentId: string,
    versionId?: string,
    options?: TraceOptions,
  ): Promise<ParagraphTrace>
  /** Finds a paragraph of one version in another, the latest by default. */
  followParagraph(
    input: FollowParagraphInput,
    options?: TraceOptions,
  ): Promise<FollowedParagraph>
  verifyAnchor(
    anchor: VersionAnchor,
    options?: { readonly documentId?: string },
  ): Promise<AnchorVerificationResult>
  getHistoryReceipt(
    documentId: string,
    versionId?: string,
  ): Promise<HistoryReceipt>
  verifyHistoryReceipt(
    receipt: HistoryReceipt,
  ): Promise<HistoryReceiptVerificationResult>
  addMilestone(input: AddMilestoneInput): Promise<Milestone>
  listMilestones(documentId: string): Promise<readonly Milestone[]>
  /** Reviews a file sent back by someone else. Stores nothing. */
  reviewReturnedDraft(
    input: ReviewReturnedDraftInput,
  ): Promise<ReturnedDraftReview>
  /**
   * Puts what was changed in a draft into the latest version, asking about
   * whatever was changed in both. Stores nothing.
   */
  combineDraft(input: CombineDraftInput): Promise<CombinedDraft>
  /** Starts a document of its own from a version, to be combined later. */
  startDraft(input: StartDraftInput): Promise<StartedDraft>
  /** What a document is a draft of, or nothing if it is not one. */
  draftOf(draftId: string): Promise<SeparateDraft | null>
  /** The drafts started from a document, oldest first. */
  listDrafts(documentId: string): Promise<readonly SeparateDraft[]>
  /**
   * Puts what was changed in a separate draft, since it was started or last
   * combined, into the latest version of its document. Stores nothing.
   */
  combineSeparateDraft(
    input: CombineSeparateDraftInput,
  ): Promise<CombinedSeparateDraft>
  /** Saves the result as the next version of the document. */
  saveCombinedDraft(input: SaveCombinedDraftInput): Promise<VersionMeta>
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
  options: HistoryTrackerOptions,
): DocumentHistoryTracker {
  const { format } = options
  const milestoneStore = options.milestones
  const draftStore = options.drafts
  const now = options.now ?? (() => new Date().toISOString())
  const nextMilestoneId =
    options.nextMilestoneId ??
    // A count would start again, and repeat itself, each time a host restarts.
    (() => `ms_${globalThis.crypto.randomUUID()}`)

  async function loadVerifiedSnapshotForMeta(
    documentId: string,
    expectedMeta: VersionMeta,
  ): Promise<VersionSnapshot> {
    const snapshot = await loadSnapshot(
      store,
      documentId,
      expectedMeta.versionId,
    )
    if (snapshot.meta.versionId !== expectedMeta.versionId) {
      throw new TrackerRefusalError(
        'integrity_mismatch',
        `Loaded version ${snapshot.meta.versionId} does not match requested version ${expectedMeta.versionId}.`,
        { versionId: expectedMeta.versionId },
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

  async function createHistoryReceiptFromChain(
    documentId: string,
    ordered: readonly VersionMeta[],
    targetMeta: VersionMeta,
    issuedAt: string,
  ): Promise<HistoryReceipt> {
    await loadVerifiedSnapshotForMeta(documentId, targetMeta)
    const digest = await computeHistoryDigest(ordered, targetMeta.versionId)
    if (digest === null) {
      throw new TrackerRefusalError(
        'version_not_found',
        `Version ${targetMeta.versionId} was not found in the document history.`,
        { versionId: targetMeta.versionId },
      )
    }
    return historyReceiptSchema.parse({
      version: 1,
      documentId,
      versionId: targetMeta.versionId,
      versionCount: digest.versionCount,
      contentHash: digest.contentHash,
      historyDigest: digest.historyDigest,
      issuedAt,
    })
  }

  async function assertDocumentNotFinal(documentId: string): Promise<void> {
    if (milestoneStore === undefined) return
    const existing = await milestoneStore.listMilestones(documentId)
    if (existing.some((milestone) => milestone.final)) {
      throw new TrackerRefusalError(
        'document_final',
        `Document ${documentId} has a final version and cannot accept new versions.`,
      )
    }
  }

  async function listHistory(documentId: string): Promise<HistoryListing> {
    const rawVersions = await loadStoreVersions(store, documentId)
    const report = verifyVersionChain(rawVersions)
    let milestoneList: readonly Milestone[] = []
    const milestoneIssues: TrackerRefusal[] = []
    if (milestoneStore !== undefined) {
      milestoneList = await milestoneStore.listMilestones(documentId)
      for (const milestone of milestoneList) {
        const parsedReceipt = parseHistoryReceipt(milestone.receipt)
        let failure: TrackerRefusal | null = null
        if (parsedReceipt.valid) {
          const check = await verifyReceiptAgainstVersions(
            parsedReceipt.receipt,
            rawVersions,
          )
          if (!check.valid) failure = check.refusal
        } else {
          failure = parsedReceipt.refusal
        }
        if (failure !== null) {
          const versionId = failure.versionId ?? milestone.versionId
          const message = `Milestone ${milestone.id} receipt is no longer valid: ${failure.message}`
          milestoneIssues.push({
            code: 'history_rewritten',
            message:
              message.length > 10_000 ? message.slice(0, 10_000) : message,
            versionId,
          })
        }
      }
    }
    return {
      documentId,
      versions: report.ordered,
      rootVersionId: report.rootVersionId,
      latestVersionId: report.latestVersionId,
      isValid: report.isValid && milestoneIssues.length === 0,
      issues: [...report.issues, ...milestoneIssues],
      report,
      milestones: milestoneList,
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
    await assertDocumentNotFinal(input.documentId)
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
    await assertDocumentNotFinal(input.documentId)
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

  /** A version and those before it. Nothing if the document has none. */
  async function loadVersionsUpTo(
    documentId: string,
    versionId?: string,
  ): Promise<readonly VersionSnapshot[]> {
    const listing = await listHistory(documentId)
    throwInvalidChain(listing.report)
    const targetVersionId = versionId ?? listing.latestVersionId
    if (targetVersionId === null) return []
    const snapshots: VersionSnapshot[] = []
    for (const meta of getVersionAncestry(listing.versions, targetVersionId)) {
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
    return snapshots
  }

  async function blameVersion(
    documentId: string,
    versionId?: string,
    options?: BlameOptions,
  ): Promise<DocumentBlame> {
    return blameVersionChain(await loadVersionsUpTo(documentId, versionId), {
      ...options,
      format: options?.format ?? format,
    })
  }

  async function traceParagraphs(
    documentId: string,
    versionId?: string,
    options?: TraceOptions,
  ): Promise<ParagraphTrace> {
    return traceVersionChain(await loadVersionsUpTo(documentId, versionId), {
      format: options?.format ?? format,
    })
  }

  async function followParagraph(
    input: FollowParagraphInput,
    options?: TraceOptions,
  ): Promise<FollowedParagraph> {
    // All of them, as either version may be the later one.
    const snapshots = await loadVersionsUpTo(input.documentId)
    return followInVersionChain(
      snapshots,
      {
        ...input,
        toVersionId:
          input.toVersionId ??
          snapshots.at(-1)?.meta.versionId ??
          input.versionId,
      },
      { format: options?.format ?? format },
    )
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

  async function getHistoryReceipt(
    documentId: string,
    versionId?: string,
  ): Promise<HistoryReceipt> {
    const rawVersions = await loadStoreVersions(store, documentId)
    const report = verifyVersionChain(rawVersions)
    throwInvalidChain(report)
    const resolvedVersionId = versionId ?? report.latestVersionId
    if (resolvedVersionId === null) {
      throw new TrackerRefusalError(
        'version_not_found',
        `Document ${documentId} has no saved versions.`,
      )
    }
    const targetMeta = report.ordered.find(
      (version) => version.versionId === resolvedVersionId,
    )
    if (!targetMeta) {
      throw new TrackerRefusalError(
        'version_not_found',
        `Version ${resolvedVersionId} was not found in the document history.`,
        { versionId: resolvedVersionId },
      )
    }
    return createHistoryReceiptFromChain(
      documentId,
      report.ordered,
      targetMeta,
      now(),
    )
  }

  async function verifyHistoryReceipt(
    receipt: HistoryReceipt,
  ): Promise<HistoryReceiptVerificationResult> {
    const parsed = parseHistoryReceipt(receipt)
    if (!parsed.valid) return { valid: false, refusal: parsed.refusal }

    let versions: readonly VersionMeta[]
    try {
      versions = await store.listVersions(parsed.receipt.documentId)
    } catch (error) {
      const mapped =
        error instanceof TrackerRefusalError
          ? error
          : toTrackerRefusalError(error, {
              versionId: parsed.receipt.versionId,
            })
      return { valid: false, refusal: mapped.refusal }
    }
    const check = await verifyReceiptAgainstVersions(parsed.receipt, versions)
    if (!check.valid) return { valid: false, refusal: check.refusal }

    // The digest covers recorded content hashes; also re-hash the stored
    // bytes of every version up to the receipt so a swapped file whose
    // recorded hash was left alone is caught too.
    const ordered = verifyVersionChain(versions).ordered
    const end = ordered.findIndex(
      (version) => version.versionId === parsed.receipt.versionId,
    )
    for (const meta of ordered.slice(0, end + 1)) {
      try {
        await verifySnapshotIntegrity(
          await loadSnapshot(store, parsed.receipt.documentId, meta.versionId),
        )
      } catch (error) {
        return {
          valid: false,
          refusal: toTrackerRefusalError(error, { versionId: meta.versionId })
            .refusal,
        }
      }
    }
    return { valid: true }
  }

  async function addMilestone(input: AddMilestoneInput): Promise<Milestone> {
    if (milestoneStore === undefined) {
      throw new TrackerRefusalError(
        'milestones_unavailable',
        'Milestone support is not configured for this tracker.',
      )
    }
    const label = input.label.trim()
    const note = input.note ?? null
    if (label.length < 1 || label.length > 120) {
      throw new TrackerRefusalError(
        'invalid_milestone',
        'A milestone label must be between 1 and 120 characters after trimming.',
      )
    }
    if (note !== null && note.length > 2_000) {
      throw new TrackerRefusalError(
        'invalid_milestone',
        'A milestone note must not exceed 2000 characters.',
      )
    }

    const existing = await milestoneStore.listMilestones(input.documentId)
    if (existing.some((milestone) => milestone.final)) {
      throw new TrackerRefusalError(
        'document_final',
        `Document ${input.documentId} has a final version and cannot accept new milestones.`,
      )
    }
    const normalizedLabel = label.toLowerCase()
    if (
      existing.some(
        (milestone) => milestone.label.trim().toLowerCase() === normalizedLabel,
      )
    ) {
      throw new TrackerRefusalError(
        'milestone_conflict',
        `A milestone labelled "${label}" already exists for document ${input.documentId}.`,
      )
    }

    const rawVersions = await loadStoreVersions(store, input.documentId)
    const report = verifyVersionChain(rawVersions)
    throwInvalidChain(report)
    const targetVersionId = input.versionId ?? report.latestVersionId
    if (targetVersionId === null) {
      throw new TrackerRefusalError(
        'version_not_found',
        `Document ${input.documentId} has no saved versions.`,
      )
    }
    const targetMeta = report.ordered.find(
      (version) => version.versionId === targetVersionId,
    )
    if (!targetMeta) {
      throw new TrackerRefusalError(
        'version_not_found',
        `Version ${targetVersionId} was not found in the document history.`,
        { versionId: targetVersionId },
      )
    }
    const isFinal = input.final === true
    if (isFinal && targetVersionId !== report.latestVersionId) {
      throw new TrackerRefusalError(
        'invalid_milestone',
        `A final milestone must target the latest version ${String(report.latestVersionId)}.`,
        { versionId: targetVersionId },
      )
    }

    const createdAt = now()
    const receipt = await createHistoryReceiptFromChain(
      input.documentId,
      report.ordered,
      targetMeta,
      createdAt,
    )
    const parsed = milestoneSchema.safeParse({
      id: nextMilestoneId(),
      documentId: input.documentId,
      versionId: targetVersionId,
      label,
      note,
      final: isFinal,
      authorId: input.authorId ?? 'local-user',
      authorName: input.authorName ?? 'Local user',
      createdAt,
      receipt,
    })
    if (!parsed.success) {
      const first = parsed.error.issues[0]
      throw new TrackerRefusalError(
        'invalid_milestone',
        `The milestone is invalid: ${first?.message ?? 'invalid shape'}.`,
        { versionId: targetVersionId },
      )
    }
    return await milestoneStore.addMilestone(parsed.data)
  }

  async function listMilestones(
    documentId: string,
  ): Promise<readonly Milestone[]> {
    if (milestoneStore === undefined) {
      throw new TrackerRefusalError(
        'milestones_unavailable',
        'Milestone support is not configured for this tracker.',
      )
    }
    return milestoneStore.listMilestones(documentId)
  }

  /** A draft and every version it might have come from, oldest first. */
  async function readDraft(input: ReviewReturnedDraftInput) {
    const report = verifyVersionChain(
      await loadStoreVersions(store, input.documentId),
    )
    throwInvalidChain(report)
    if (report.ordered.length === 0) {
      throw new TrackerRefusalError(
        'document_not_found',
        'The document has no versions to compare a returned draft with.',
      )
    }
    if (
      input.baseVersionId !== undefined &&
      !report.ordered.some(
        (version) => version.versionId === input.baseVersionId,
      )
    ) {
      throw new TrackerRefusalError(
        'version_not_found',
        `Version ${input.baseVersionId} is not in this document's history.`,
      )
    }
    const versions: (ReviewableVersion & { readonly bytes: Uint8Array })[] = []
    for (const meta of report.ordered) {
      const snapshot = await loadSnapshot(
        store,
        input.documentId,
        meta.versionId,
      )
      await verifySnapshotIntegrity(snapshot)
      versions.push({
        meta,
        bytes: snapshot.bytes,
        views: await readDocumentViews(format, snapshot.bytes),
      })
    }
    return {
      contentHash: await sha256Hex(input.bytes),
      returned: await readDocumentViews(format, input.bytes),
      versions,
      ...(input.baseVersionId === undefined
        ? {}
        : { baseVersionId: input.baseVersionId }),
    }
  }

  async function reviewReturnedDraft(
    input: ReviewReturnedDraftInput,
  ): Promise<ReturnedDraftReview> {
    try {
      return reviewAgainstVersions({
        documentId: input.documentId,
        ...(await readDraft(input)),
      })
    } catch (error) {
      throw toTrackerRefusalError(error)
    }
  }

  async function combineInto(input: {
    readonly documentId: string
    readonly base: ReturnedDraftBase
    readonly baseBytes: Uint8Array
    readonly latest: VersionSnapshot
    readonly bytes: Uint8Array
    readonly currentVersionId?: string
    readonly choices?: CombineDraftInput['choices']
  }): Promise<CombinedDraft> {
    const { versionId } = input.latest.meta
    if (format.combine === undefined) {
      throw new TrackerRefusalError(
        'unsupported_construct',
        'Drafts in this format cannot be combined.',
      )
    }
    if (
      input.currentVersionId !== undefined &&
      input.currentVersionId !== versionId
    ) {
      throw new TrackerRefusalError(
        'stale_base_version',
        `The draft was being combined with version ${input.currentVersionId}, but the latest is ${versionId}.`,
        { versionId: input.currentVersionId },
      )
    }
    const combined = await format.combine({
      base: input.baseBytes,
      current: input.latest.bytes,
      draft: input.bytes,
      choices: input.choices ?? {},
      align: alignDrafts,
    })
    return {
      documentId: input.documentId,
      base: input.base,
      currentVersionId: versionId,
      undecided: combined.items.filter(({ choice }) => choice === null).length,
      ...combined,
      items: combined.items.map(withDeltas),
    }
  }

  async function combineDraft(
    input: CombineDraftInput,
  ): Promise<CombinedDraft> {
    await assertDocumentNotFinal(input.documentId)
    try {
      const draft = await readDraft(input)
      const { base } = findDraftBase(draft)
      const from = draft.versions.find(
        ({ meta }) => meta.versionId === base.versionId,
      )!
      return await combineInto({
        ...input,
        base,
        baseBytes: from.bytes,
        latest: draft.versions.at(-1)!,
      })
    } catch (error) {
      throw toTrackerRefusalError(error)
    }
  }

  function requireDraftStore(): DraftStore {
    if (draftStore === undefined) {
      throw new TrackerRefusalError('drafts_unavailable')
    }
    return draftStore
  }

  async function startDraft(input: StartDraftInput): Promise<StartedDraft> {
    const drafts = requireDraftStore()
    const from = await loadVerifiedVersion(input.documentId, input.versionId)
    // The draft is new, so nothing stops this but an id that is taken.
    const version = await saveVersion({
      documentId: input.draftId,
      baseVersionId: null,
      bytes: from.bytes,
      reason: input.reason,
      ...(input.authorId === undefined ? {} : { authorId: input.authorId }),
      ...(input.authorName === undefined
        ? {}
        : { authorName: input.authorName }),
    })
    const draft: SeparateDraft = {
      draftId: input.draftId,
      documentId: input.documentId,
      versionId: from.meta.versionId,
      authorId: version.authorId,
      authorName: version.authorName,
      createdAt: now(),
      combined: null,
    }
    await drafts.saveDraft(draft)
    return { draft, version }
  }

  async function combineSeparateDraft(
    input: CombineSeparateDraftInput,
  ): Promise<CombinedSeparateDraft> {
    const draft = await requireDraftStore().loadDraft(input.draftId)
    if (draft === null) {
      throw new TrackerRefusalError(
        'document_not_found',
        'This document is not a draft of another.',
      )
    }
    const { documentId, combined: last } = draft
    await assertDocumentNotFinal(documentId)
    const latest = await loadVerifiedVersion(documentId)
    const theirs = await loadVerifiedVersion(draft.draftId)
    const draftVersionId = theirs.meta.versionId
    if (
      input.draftVersionId !== undefined &&
      input.draftVersionId !== draftVersionId
    ) {
      throw new TrackerRefusalError(
        'stale_base_version',
        `The draft was at version ${input.draftVersionId} when the choices were made, but its latest is ${draftVersionId}.`,
        { versionId: input.draftVersionId },
      )
    }
    // Once combined, only what changed in the draft since then is new.
    const from = last
      ? await loadVerifiedVersion(draft.draftId, last.draftVersionId)
      : await loadVerifiedVersion(documentId, draft.versionId)
    try {
      const combined = await combineInto({
        ...input,
        documentId,
        base: {
          versionId: last?.versionId ?? draft.versionId,
          match: 'chosen',
          score: 1,
          ambiguous: false,
          candidates: [],
        },
        baseBytes: from.bytes,
        latest,
        bytes: theirs.bytes,
      })
      return { ...combined, draftId: draft.draftId, draftVersionId }
    } catch (error) {
      throw toTrackerRefusalError(error)
    }
  }

  async function saveCombinedDraft(
    input: SaveCombinedDraftInput,
  ): Promise<VersionMeta> {
    const { draftId, draftVersionId, currentVersionId, choices, ...rest } =
      input
    const { bytes, documentId, undecided } = await combineSeparateDraft({
      draftId,
      draftVersionId,
      currentVersionId,
      choices,
    })
    if (bytes === null) {
      throw new TrackerRefusalError(
        'undecided_changes',
        `${String(undecided)} changes still need a choice.`,
      )
    }
    const saved = await saveVersion({
      ...rest,
      documentId,
      baseVersionId: currentVersionId,
      bytes,
    })
    const drafts = requireDraftStore()
    const draft = (await drafts.loadDraft(draftId))!
    await drafts.saveDraft({
      ...draft,
      combined: {
        draftVersionId,
        versionId: saved.versionId,
        createdAt: now(),
      },
    })
    return saved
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
    traceParagraphs,
    followParagraph,
    verifyAnchor,
    getHistoryReceipt,
    verifyHistoryReceipt,
    addMilestone,
    listMilestones,
    reviewReturnedDraft,
    combineDraft,
    startDraft,
    draftOf: async (draftId) => requireDraftStore().loadDraft(draftId),
    listDrafts: async (documentId) =>
      [...(await requireDraftStore().listDrafts(documentId))].sort(
        (left, right) =>
          Date.parse(left.createdAt) - Date.parse(right.createdAt),
      ),
    combineSeparateDraft,
    saveCombinedDraft,
  }
}
