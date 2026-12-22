import { z } from 'zod'

import { versionHashSchema } from './schema'

const id = z.string().min(1).max(255)

/**
 * That a document was sent to someone. Private to the library, so nothing that
 * writes a file to give away has any way of including one.
 */
export const sentRecordSchema = z
  .object({
    id,
    documentId: id,
    /** The latest version that was sent. */
    versionId: id,
    /** The document alone, some of its versions, or its whole history. */
    included: z.enum(['document', 'chosen-versions', 'full-history']),
    /** Every version that was in it, including `versionId`. */
    versionIds: z.array(id).min(1).max(10_000),
    /** Who it went to, as written by whoever sent it. */
    recipients: z.array(z.string().trim().min(1).max(1_000)).min(1).max(100),
    note: z.string().max(2_000).nullable(),
    sentAt: z.string().datetime({ offset: true }),
    authorId: id,
    authorName: z.string().min(1).max(1_000),
    fileName: z.string().min(1).max(1_000),
    /** SHA-256 of the exact file that was sent. */
    fileHash: versionHashSchema,
    /** A random id put in that file, to know it by once it was changed. */
    fileId: id.nullable(),
  })
  .strict()
  .refine(({ versionId, versionIds }) => versionIds.includes(versionId), {
    message: 'The version sent has to be among those included.',
  })
export type SentRecord = z.infer<typeof sentRecordSchema>

export interface SentStore {
  /** Oldest first. */
  listSent(documentId: string): Promise<readonly SentRecord[]>
  /** Adding the same one again changes nothing. */
  addSent(record: SentRecord): Promise<void>
  /** Which sendings a file that came back may belong to, in any document. */
  findSent(file: {
    readonly fileHash?: string
    readonly fileId?: string
  }): Promise<readonly SentRecord[]>
}
