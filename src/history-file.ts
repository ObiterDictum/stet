import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate'
import { z } from 'zod'

import {
  assertValidVersionChain,
  orderVerifiedSnapshots,
  verifySnapshotIntegrity,
} from './chain'
import { checkConfirmations } from './confirmations'
import {
  createInMemoryDraftStore,
  type DraftStore,
  type SeparateDraft,
} from './drafts'
import { TrackerRefusalError } from './errors'
import { createInMemoryMilestoneStore, type MilestoneStore } from './milestones'
import { openProtected, PROTECTED, PROTECTION } from './protected-file'
import {
  historyDigestEntry,
  historyPositions,
  type HistoryPosition,
  verifyReceiptAgainstVersions,
} from './receipts'
import {
  documentVersionMetaSchema,
  milestoneSchema,
  separateDraftSchema,
  versionHashSchema,
  type Milestone,
} from './schema'
import {
  createInMemoryVersionStore,
  type InMemoryVersionStoreOptions,
  type VersionSnapshot,
  type VersionStore,
} from './storage'

/** What a history file is called on disk: `Lease.stet`. */
export const HISTORY_FILE_EXTENSION = 'stet'
export const HISTORY_FILE_MEDIA_TYPE = 'application/vnd.stet.history+zip'
export const HISTORY_FILE_FORMAT = 'stet-history'
export const HISTORY_FILE_VERSION = 2

const MANIFEST = 'history.json'
const READ_ME = 'README.txt'
const MAX_VERSIONS = 10_000
const DEFAULT_MAX_BYTES = 512 * 1024 * 1024

/** One document and everything recorded about it. */
export type DocumentHistory = {
  readonly documentId: string
  readonly title: string
  /** What each version is when it is a file of its own, such as `docx`. */
  readonly fileExtension: string
  /** Oldest first. Some may be left out: see `chooseVersions`. */
  readonly versions: readonly VersionSnapshot[]
  readonly milestones: readonly Milestone[]
  /** Set if the document is itself a separate draft of another. */
  readonly draftOf: SeparateDraft | null
}

const manifestSchema = z
  .object({
    format: z.literal(HISTORY_FILE_FORMAT),
    formatVersion: z.union([z.literal(1), z.literal(HISTORY_FILE_VERSION)]),
    document: z
      .object({
        id: z.string().min(1).max(255),
        title: z.string().max(1_000),
        fileExtension: z.string().regex(/^[a-z0-9]{1,16}$/),
      })
      .strict(),
    versions: z
      .array(
        documentVersionMetaSchema.omit({
          documentId: true,
          versionNumber: true,
        }),
      )
      .min(1)
      .max(MAX_VERSIONS),
    milestones: z.array(milestoneSchema),
    draftOf: separateDraftSchema.nullable(),
    historyDigest: versionHashSchema,
    /** Anything else, by name. A file has to make sense without it. */
    extensions: z.record(z.string(), z.unknown()).optional(),
  })
  .strict()
  .refine(
    ({ formatVersion, extensions, versions, milestones }) =>
      formatVersion > 1 ||
      (extensions === undefined &&
        [...versions, ...milestones].every(
          ({ confirmation }) => confirmation === undefined,
        )),
    { message: 'Version 1 has no confirmations or extensions.' },
  )
type Manifest = z.infer<typeof manifestSchema>

function invalid(message: string, versionId?: string): TrackerRefusalError {
  return new TrackerRefusalError(
    'invalid_history_file',
    message,
    versionId === undefined ? undefined : { versionId },
  )
}

function parseManifest(value: unknown): Manifest {
  const parsed = manifestSchema.safeParse(value)
  if (parsed.success) return parsed.data
  const first = parsed.error.issues[0]
  throw invalid(
    `The history record is malformed at ${first?.path.join('.') || 'its top level'}: ${first?.message ?? 'invalid shape'}`,
  )
}

function versionFile(position: number, fileExtension: string): string {
  return `versions/${String(position)}.${fileExtension}`
}

async function checkMilestones(manifest: Manifest): Promise<void> {
  for (const milestone of manifest.milestones) {
    const { receipt } = milestone
    if (
      milestone.documentId !== manifest.document.id ||
      receipt.documentId !== manifest.document.id ||
      receipt.versionId !== milestone.versionId
    ) {
      throw invalid(
        `Milestone ${milestone.id} belongs to another document or version.`,
      )
    }
    const check = await verifyReceiptAgainstVersions(receipt, manifest.versions)
    if (!check.valid) throw new TrackerRefusalError(check.refusal)
  }
  const { draftOf } = manifest
  if (draftOf !== null && draftOf.draftId !== manifest.document.id) {
    throw invalid('The record of what this is a draft of names another draft.')
  }
}

/** Finds each version's place, once the stretches between gaps agree. */
async function locate(
  versions: Manifest['versions'],
): Promise<readonly HistoryPosition[]> {
  const positions = await historyPositions(versions)
  versions.forEach(({ versionId, leftOutBefore }, index) => {
    if (
      leftOutBefore &&
      leftOutBefore.digestBefore !== (positions[index - 1]?.digest ?? null)
    ) {
      throw new TrackerRefusalError(
        'history_rewritten',
        `The history before version ${versionId} is not the one its versions were left out of.`,
        { versionId },
      )
    }
  })
  return positions
}

function oneLine(text: string): string {
  return text.replace(/\s+/gu, ' ').trim()
}

function leftOutLine(count: number): string {
  return count === 1
    ? '(1 version is not included here)'
    : `(${String(count)} versions are not included here)`
}

/** For whoever opens the file without Stet. Never read back. */
function describe(
  manifest: Manifest,
  positions: readonly HistoryPosition[],
): string {
  const { document, milestones } = manifest
  const lines = positions.flatMap(({ meta: version, position }) => [
    ...(version.leftOutBefore
      ? ['', leftOutLine(version.leftOutBefore.count)]
      : []),
    '',
    versionFile(position, document.fileExtension),
    `  Saved by ${oneLine(version.authorName)} on ${version.createdAt}`,
    ...(version.reason ? [`  ${oneLine(version.reason)}`] : []),
    ...milestones
      .filter(({ versionId }) => versionId === version.versionId)
      .map(
        ({ label, final }) =>
          `  Marked "${oneLine(label)}"${final ? ' (final)' : ''}`,
      ),
  ])
  return [
    oneLine(document.title) || 'Untitled document',
    '',
    'This file holds a document and its history. Each version is an ordinary',
    'file in the "versions" folder and can be opened by itself. history.json',
    'records who saved each one and when.',
    '',
    'The versions, oldest first:',
    ...lines,
    '',
  ].join('\r\n')
}

function assertFits(sizes: readonly number[], maxBytes: number): void {
  if (sizes.reduce((total, size) => total + size, 0) > maxBytes) {
    throw invalid(`The history is larger than ${String(maxBytes)} bytes.`)
  }
}

export type HistoryFileOptions = {
  /** The most the contents may come to, unpacked. 512 MiB if omitted. */
  readonly maxBytes?: number
}

export type ReadHistoryFileOptions = HistoryFileOptions & {
  /** For a file made with `protectHistoryFile`. */
  readonly password?: string
}

/**
 * Puts a document and its history in one file. The same history always gives
 * the same bytes. Refuses a history that does not check out.
 */
export async function writeHistoryFile(
  history: DocumentHistory,
  options: HistoryFileOptions = {},
): Promise<Uint8Array> {
  const ordered = await orderVerifiedSnapshots(history.versions)
  const versions = ordered.map(({ meta }) => ({
    ...historyDigestEntry(meta),
    ...(meta.leftOutBefore ? { leftOutBefore: meta.leftOutBefore } : {}),
    ...(meta.confirmation ? { confirmation: meta.confirmation } : {}),
  }))
  const positions = await historyPositions(versions)
  if (versions.length === 0) throw invalid('The history has no versions.')
  const manifest = parseManifest({
    format: HISTORY_FILE_FORMAT,
    formatVersion: HISTORY_FILE_VERSION,
    document: {
      id: history.documentId,
      title: history.title,
      fileExtension: history.fileExtension,
    },
    versions,
    milestones: history.milestones,
    draftOf: history.draftOf,
    historyDigest: positions.at(-1)!.digest,
  })
  await locate(manifest.versions)
  await checkMilestones(manifest)
  await checkConfirmations({ ...manifest, documentId: history.documentId })

  const files: Record<string, Uint8Array> = {
    [READ_ME]: strToU8(describe(manifest, positions)),
    [MANIFEST]: strToU8(`${JSON.stringify(manifest, null, 2)}\n`),
  }
  ordered.forEach(({ bytes }, index) => {
    files[versionFile(positions[index]!.position, history.fileExtension)] =
      bytes
  })
  assertFits(
    Object.values(files).map(({ byteLength }) => byteLength),
    options.maxBytes ?? DEFAULT_MAX_BYTES,
  )
  return zipSync(files, { mtime: new Date(1980, 0, 1) })
}

function unpack(bytes: Uint8Array, maxBytes: number) {
  const sizes = new Map<string, number>()
  try {
    return unzipSync(bytes, {
      filter({ name, originalSize }) {
        if (
          ![MANIFEST, PROTECTION, PROTECTED].includes(name) &&
          !name.startsWith('versions/')
        ) {
          return false
        }
        // Which of two a reader took would be up to the reader.
        if (sizes.has(name)) throw invalid(`${name} appears more than once.`)
        sizes.set(name, originalSize)
        assertFits([...sizes.values()], maxBytes)
        return true
      },
    })
  } catch (error) {
    if (error instanceof TrackerRefusalError) throw error
    throw invalid('This is not a history file, or it is damaged.')
  }
}

function readManifest(bytes: Uint8Array): Manifest {
  let value: unknown
  try {
    value = JSON.parse(strFromU8(bytes))
  } catch {
    throw invalid('The history record cannot be read.')
  }
  const head = z
    .object({
      format: z.literal(HISTORY_FILE_FORMAT),
      formatVersion: z.number().int().positive(),
    })
    .safeParse(value)
  if (head.success && head.data.formatVersion > HISTORY_FILE_VERSION) {
    throw new TrackerRefusalError('newer_history_file')
  }
  return parseManifest(value)
}

/**
 * Reads a history file and checks all of it: every version against its hash,
 * the order they were saved in, and each milestone against the history it was
 * recorded on. Throws a `TrackerRefusalError` if anything disagrees, or with
 * `password_needed` or `wrong_password` if it is protected.
 */
export async function readHistoryFile(
  bytes: Uint8Array,
  options: ReadHistoryFileOptions = {},
): Promise<DocumentHistory> {
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES
  let files = unpack(bytes, maxBytes)
  const protection = files[PROTECTION]
  if (protection) {
    files = unpack(
      await openProtected(protection, files[PROTECTED], options.password),
      maxBytes,
    )
  }
  const record = files[MANIFEST]
  if (!record) throw invalid('This is not a history file.')
  const manifest = readManifest(record)
  const { document, versions } = manifest

  const ordered = assertValidVersionChain(versions)
  if (ordered.some((meta, index) => meta !== versions[index])) {
    throw invalid('The versions are not listed oldest first.')
  }
  const positions = await locate(versions)
  if (positions.at(-1)?.digest !== manifest.historyDigest) {
    throw new TrackerRefusalError(
      'history_rewritten',
      'The history record was changed after the file was written.',
    )
  }
  await checkMilestones(manifest)
  await checkConfirmations({ ...manifest, documentId: document.id })

  const snapshots: VersionSnapshot[] = []
  for (const [index, meta] of versions.entries()) {
    const { position } = positions[index]!
    const content = files[versionFile(position, document.fileExtension)]
    if (!content) {
      throw invalid(
        `Version ${meta.versionId} is missing from the file.`,
        meta.versionId,
      )
    }
    const snapshot = { meta, bytes: content }
    await verifySnapshotIntegrity(snapshot)
    snapshots.push(snapshot)
  }
  return {
    documentId: document.id,
    title: document.title,
    fileExtension: document.fileExtension,
    versions: snapshots,
    milestones: manifest.milestones,
    draftOf: manifest.draftOf,
  }
}

export type HistoryStores = {
  readonly store: VersionStore
  readonly milestones: MilestoneStore
  readonly drafts: DraftStore
}

/** Stores holding a history, to give to `createHistoryTracker`. */
export async function openHistoryStores(
  history: DocumentHistory,
  options: Omit<InMemoryVersionStoreOptions, 'histories'> = {},
): Promise<HistoryStores> {
  const milestones = createInMemoryMilestoneStore()
  for (const milestone of history.milestones) {
    await milestones.addMilestone(milestone)
  }
  const drafts = createInMemoryDraftStore()
  if (history.draftOf) await drafts.saveDraft(history.draftOf)
  return {
    store: createInMemoryVersionStore({
      // Two people carrying on from the same file must not reuse an id.
      nextVersionId: () => `ver_${globalThis.crypto.randomUUID()}`,
      ...options,
      histories: [
        { documentId: history.documentId, versions: history.versions },
      ],
    }),
    milestones,
    drafts,
  }
}

/** Gathers a document's history from wherever a host keeps it. */
export async function collectHistory(
  stores: Pick<HistoryStores, 'store'> & Partial<HistoryStores>,
  document: Pick<DocumentHistory, 'documentId' | 'title' | 'fileExtension'>,
): Promise<DocumentHistory> {
  const { documentId, title, fileExtension } = document
  const versions: VersionSnapshot[] = []
  for (const meta of await stores.store.listVersions(documentId)) {
    versions.push(await stores.store.loadVersion(documentId, meta.versionId))
  }
  return {
    documentId,
    title,
    fileExtension,
    versions: await orderVerifiedSnapshots(versions),
    milestones: (await stores.milestones?.listMilestones(documentId)) ?? [],
    draftOf: (await stores.drafts?.loadDraft(documentId)) ?? null,
  }
}
