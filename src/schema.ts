import { z } from 'zod'

const trackerIdSchema = z.string().min(1).max(255)

/**
 * The part of a version's lineage that the tracker reads. Additional lineage
 * fields are preserved so a host's own lineage passes through unchanged.
 */
export const versionLineageSchema = z
  .object({
    baseVersionId: trackerIdSchema,
    versionId: trackerIdSchema,
  })
  .passthrough()
export type VersionLineage = z.infer<typeof versionLineageSchema>

export const versionHashSchema = z
  .string()
  .regex(
    /^[0-9a-f]{64}$/,
    'A version hash must be a lowercase hex SHA-256 digest.',
  )
export type VersionHash = z.infer<typeof versionHashSchema>

export const versionLocatorSchema = z
  .object({
    storyPartName: trackerIdSchema.optional(),
    paragraphId: trackerIdSchema.optional(),
    sentenceIndex: z.number().int().nonnegative().optional(),
    startOffset: z.number().int().nonnegative().optional(),
    endOffset: z.number().int().nonnegative().optional(),
  })
  .strict()
  .refine(
    (locator) =>
      locator.startOffset === undefined ||
      locator.endOffset === undefined ||
      locator.endOffset >= locator.startOffset,
    {
      path: ['endOffset'],
      message: 'A locator end offset must not precede its start offset.',
    },
  )
export type VersionLocator = z.infer<typeof versionLocatorSchema>

export const versionAnchorSchema = z
  .object({
    documentId: trackerIdSchema,
    versionId: trackerIdSchema,
    contentHash: versionHashSchema,
    locator: versionLocatorSchema.optional(),
  })
  .strict()
export type VersionAnchor = z.infer<typeof versionAnchorSchema>

export const versionEvidenceKindSchema = z.enum([
  'verify',
  'redact',
  'agent',
  'comment',
  'audit',
])
export type VersionEvidenceKind = z.infer<typeof versionEvidenceKindSchema>

export const versionEvidenceLinkSchema = z
  .object({
    id: trackerIdSchema,
    kind: versionEvidenceKindSchema,
    anchor: versionAnchorSchema,
    createdAt: z.string().datetime({ offset: true }),
    summary: z.string().max(10_000).optional(),
  })
  .strict()
export type VersionEvidenceLink = z.infer<typeof versionEvidenceLinkSchema>

/**
 * Portable receipt proving the history digest at a specific version. The
 * digest algorithm is documented in `receipts.ts` and the tracker docs.
 */
export const historyReceiptSchema = z
  .object({
    version: z.literal(1),
    documentId: trackerIdSchema,
    versionId: trackerIdSchema,
    versionCount: z.number().int().positive(),
    contentHash: versionHashSchema,
    historyDigest: versionHashSchema,
    issuedAt: z.string().datetime({ offset: true }),
  })
  .strict()
export type HistoryReceipt = z.infer<typeof historyReceiptSchema>

/** Proof that the holder of a key saved something. See `confirmations.ts`. */
export const confirmationSchema = z
  .object({
    /** The method, a colon, and the public key in base64. */
    key: z.string().regex(/^[a-z0-9-]{1,40}:[A-Za-z0-9+/]{1,10000}={0,2}$/),
    signature: z.string().regex(/^[A-Za-z0-9+/]{1,20000}={0,2}$/),
  })
  .strict()
export type Confirmation = z.infer<typeof confirmationSchema>

/**
 * A named, append-only marker on a document version. The embedded receipt
 * records the history digest at the version when the milestone was added.
 */
export const milestoneSchema = z
  .object({
    id: trackerIdSchema,
    documentId: trackerIdSchema,
    versionId: trackerIdSchema,
    label: z.string().trim().min(1).max(120),
    note: z.string().max(2_000).nullable(),
    final: z.boolean(),
    authorId: trackerIdSchema,
    authorName: z.string().min(1).max(1_000),
    createdAt: z.string().datetime({ offset: true }),
    receipt: historyReceiptSchema,
    confirmation: confirmationSchema.optional(),
  })
  .strict()
export type Milestone = z.infer<typeof milestoneSchema>

/** What a separate draft was started from, and when it was last combined. */
export const separateDraftSchema = z
  .object({
    draftId: trackerIdSchema,
    documentId: trackerIdSchema,
    versionId: trackerIdSchema,
    authorId: trackerIdSchema,
    authorName: z.string().min(1).max(1_000),
    createdAt: z.string().datetime({ offset: true }),
    combined: z
      .object({
        draftVersionId: trackerIdSchema,
        versionId: trackerIdSchema,
        createdAt: z.string().datetime({ offset: true }),
      })
      .strict()
      .nullable(),
  })
  .strict()

/** Stands for versions that a copy of a history does not include. */
export const leftOutVersionsSchema = z
  .object({
    count: z.number().int().positive().max(1_000_000),
    /** The version before them that is included, or `null` if there is none. */
    afterVersionId: trackerIdSchema.nullable(),
    /** The history digest at that version, or `null`. */
    digestBefore: versionHashSchema.nullable(),
    /** The history digest at the last of them. */
    digestAfter: versionHashSchema,
  })
  .strict()
  .refine(
    ({ afterVersionId, digestBefore }) =>
      (afterVersionId === null) === (digestBefore === null),
    { message: 'A version and its digest must be given together.' },
  )
export type LeftOutVersions = z.infer<typeof leftOutVersionsSchema>

export const documentVersionMetaSchema = z
  .object({
    versionId: trackerIdSchema,
    parentVersionId: trackerIdSchema.nullable(),
    contentHash: versionHashSchema,
    authorId: trackerIdSchema,
    authorName: z.string().min(1).max(1_000),
    createdAt: z.string().datetime({ offset: true }),
    reason: z.string().max(10_000).nullable(),
    lineage: versionLineageSchema.optional(),
    documentId: trackerIdSchema.optional(),
    versionNumber: z.number().int().positive().optional(),
    restoredFromVersionId: trackerIdSchema.optional(),
    leftOutBefore: leftOutVersionsSchema.optional(),
    confirmation: confirmationSchema.optional(),
  })
  .strict()
export type DocumentVersionMetaWire = z.infer<typeof documentVersionMetaSchema>

export const trackerRefusalCodeSchema = z.enum([
  'document_not_found',
  'version_not_found',
  'stale_base_version',
  'invalid_lineage',
  'invalid_package',
  'integrity_mismatch',
  'unsupported_construct',
  'unresolvable_identity',
  'ambiguous_identity',
  'missing_property_snapshot',
  'identical_content',
  'anchor_mismatch',
  'version_id_conflict',
  'history_rewritten',
  'invalid_receipt',
  'invalid_milestone',
  'milestone_conflict',
  'document_final',
  'milestones_unavailable',
  'drafts_unavailable',
  'undecided_changes',
  'invalid_history_file',
  'newer_history_file',
  'versions_left_out',
  'document_exists',
  'newer_library',
  'library_locked',
  'wrong_recovery_code',
  'already_encrypted',
  'not_encrypted',
  'backup_unavailable',
  'confirmation_mismatch',
  'password_needed',
  'wrong_password',
  'password_too_short',
])
export type TrackerRefusalCode = z.infer<typeof trackerRefusalCodeSchema>

export const trackerRefusalSchema = z
  .object({
    code: trackerRefusalCodeSchema,
    message: z.string().min(1).max(10_000),
    versionId: trackerIdSchema.optional(),
    partName: trackerIdSchema.optional(),
    paragraphId: trackerIdSchema.optional(),
    detail: z.string().max(10_000).optional(),
  })
  .strict()
export type TrackerRefusal = z.infer<typeof trackerRefusalSchema>
