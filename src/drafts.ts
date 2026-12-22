import type { CombineChoice } from './model'
import type { CombinedDraft } from './combine-drafts'
import type { VersionMeta } from './storage'

/** A document started from a version of another, to be combined with it later. */
export type SeparateDraft = {
  /** The draft is a document of its own, with its own versions. */
  readonly draftId: string
  readonly documentId: string
  /** The version of the document it was started from. */
  readonly versionId: string
  readonly authorId: string
  readonly authorName: string
  readonly createdAt: string
  /** The last time it was combined with the document. */
  readonly combined: {
    readonly draftVersionId: string
    readonly versionId: string
    readonly createdAt: string
  } | null
}

/** Remembers which documents are drafts of which. */
export interface DraftStore {
  loadDraft(draftId: string): Promise<SeparateDraft | null>
  listDrafts(documentId: string): Promise<readonly SeparateDraft[]>
  /** Adds a draft, or replaces what was known of it. */
  saveDraft(draft: SeparateDraft): Promise<void>
}

/** Stored and returned values are copies, and listings keep their order. */
export function createInMemoryDraftStore(): DraftStore {
  const drafts = new Map<string, SeparateDraft>()
  return {
    async loadDraft(draftId) {
      return structuredClone(drafts.get(draftId) ?? null)
    },
    async listDrafts(documentId) {
      return structuredClone(
        [...drafts.values()].filter((draft) => draft.documentId === documentId),
      )
    },
    async saveDraft(draft) {
      drafts.set(draft.draftId, structuredClone(draft))
    },
  }
}

export type StartDraftInput = {
  readonly documentId: string
  /** The latest if omitted. */
  readonly versionId?: string
  /** What the new document is to be called by. It must not exist yet. */
  readonly draftId: string
  readonly reason: string | null
  readonly authorId?: string
  readonly authorName?: string
}

export type StartedDraft = {
  readonly draft: SeparateDraft
  /** The first version of the draft. */
  readonly version: VersionMeta
}

export type CombineSeparateDraftInput = {
  readonly draftId: string
  /** The versions the choices were made against. Refused if there are newer. */
  readonly draftVersionId?: string
  readonly currentVersionId?: string
  /** What was decided, by the id of an item from an earlier call. */
  readonly choices?: Readonly<Record<string, CombineChoice>>
}

export type CombinedSeparateDraft = CombinedDraft & {
  readonly draftId: string
  readonly draftVersionId: string
}

export type SaveCombinedDraftInput = Required<CombineSeparateDraftInput> & {
  readonly reason: string | null
  readonly authorId?: string
  readonly authorName?: string
}
