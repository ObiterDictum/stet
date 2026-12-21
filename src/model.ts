/**
 * Format-neutral document model used by the tracker's comparison, blame, and
 * anchor analysis. Converters translate a concrete document format into these
 * types so the analysis does not depend on any format's internal model.
 */

export type TrackedParagraph = {
  /** Stable identifier for the paragraph within its document, when provided. */
  readonly id?: string
  /** Format-provided identity carried across versions for alignment. */
  readonly sourceId?: string
  readonly text: string
  readonly style?: string
  /** Opaque formatting signature: equal signatures mean equal formatting. */
  readonly formatSignature: string
}

export type TrackedTable = {
  /** Opaque table content; equal contents identify the same table. */
  readonly content: string
  readonly rowCount: number
  readonly cellCount: number
}

export type TrackedStory = {
  /** Stable key for the story (for Word, the part name). */
  readonly id: string
  readonly kind: string
  readonly paragraphs: readonly TrackedParagraph[]
  readonly tables: readonly TrackedTable[]
}

export type TrackedRevisionKind = 'insert' | 'delete' | 'move' | 'property'

export type TrackedRevisionElementName =
  'ins' | 'del' | 'moveFrom' | 'moveTo' | 'rPrChange' | 'pPrChange'

export type TrackedRevisionUndecidable =
  'unsupported-move' | 'missing-property-snapshot'

/** An in-document revision mark (for Word, a tracked change). */
export type TrackedRevision = {
  readonly id: string
  readonly kind: TrackedRevisionKind
  /** Format-level element name for the revision mark (Word: ins, del, ...). */
  readonly sourceElement?: TrackedRevisionElementName
  /** Format-level revision identifier (Word: ooxmlId). */
  readonly sourceId?: string
  readonly author?: string
  readonly date?: string
  readonly storyId: string
  readonly paragraphId?: string
  readonly runId?: string
  readonly text: string
  readonly undecidable?: TrackedRevisionUndecidable
  readonly direction?: 'from' | 'to'
  readonly scope?: 'run' | 'paragraph'
  readonly pairId?: string
}

export type TrackedPart = {
  /** Non-story part name (Word: styles, numbering, relationships, ...). */
  readonly name: string
  /** Opaque canonical signature: equal signatures mean unchanged content. */
  readonly signature: string
}

export type TrackedDocument = {
  readonly stories: readonly TrackedStory[]
  readonly changes: readonly TrackedRevision[]
  readonly parts: readonly TrackedPart[]
}

export type DocumentFormat = {
  readonly id: string
  read(bytes: Uint8Array): Promise<TrackedDocument>
}

/** Raised by a `DocumentFormat` when bytes cannot be read as that format. */
export class DocumentFormatError extends Error {
  readonly formatId: string | undefined
  readonly code: string | undefined

  constructor(
    message: string,
    options: { readonly formatId?: string; readonly code?: string } = {},
  ) {
    super(message)
    this.name = 'DocumentFormatError'
    this.formatId = options.formatId
    this.code = options.code
  }
}

/** Returns a paragraph's document-local identifier, or its position if absent. */
export function trackedParagraphId(
  paragraph: TrackedParagraph,
  index: number,
): string {
  return paragraph.id ?? paragraph.sourceId ?? `paragraph-${index + 1}`
}
