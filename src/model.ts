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
  /** Its automatic number as shown, such as "4.2" or "(a)". Not in `text`. */
  readonly label?: string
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

/**
 * A document read with its in-document revision marks applied both ways.
 * `unresolved` lists marks that could not be applied; when it is not empty the
 * two views are incomplete and must not be presented as definitive.
 */
export type TrackedDocumentViews = {
  /** The text as it stood before any revision mark. */
  readonly original: TrackedDocument
  /** The text with every revision mark applied. */
  readonly current: TrackedDocument
  readonly revisions: readonly TrackedRevision[]
  readonly unresolved: readonly TrackedRevision[]
}

/** Pairs of paragraphs in two drafts, by their place, and which were moved. */
export type CombineAlignment = {
  readonly pairs: readonly (readonly [number, number])[]
  /** Places in the second draft. */
  readonly moved: ReadonlySet<number>
}

/** Leave it as it is, take the draft's, or have both changes. */
export type CombineChoice = 'current' | 'draft' | 'combined'

/** Something a draft changed, and what is to become of it. */
export type CombineItem = {
  /** Stays the same while the three documents do. */
  readonly id: string
  readonly place: 'document' | 'header' | 'footer' | 'footnote' | 'endnote'
  readonly kind: 'changed' | 'formatting' | 'added' | 'removed' | 'moved'
  /** Moved as well as changed. */
  readonly moved: boolean
  /** Taking the draft's puts it back where it was before the current version
   * moved it. */
  readonly undoesMove: boolean
  /** Taking the draft's loses a comment added in the current version. */
  readonly losesComment: boolean
  /** Changed in both since the version they started from. */
  readonly bothChanged: boolean
  /** Both changed the same formatting, and the current version's is kept. */
  readonly formattingClash: boolean
  /** Nothing where it is not in that document. */
  readonly baseText: string | null
  readonly currentText: string | null
  readonly draftText: string | null
  readonly combinedText: string | null
  readonly options: readonly CombineChoice[]
  /** Nothing if someone has to decide. */
  readonly choice: CombineChoice | null
}

export type CombineInput = {
  /** What the other two were both made from. */
  readonly base: Uint8Array
  readonly current: Uint8Array
  readonly draft: Uint8Array
  readonly choices: Readonly<Record<string, CombineChoice>>
  align(
    from: readonly Pick<TrackedParagraph, 'text' | 'sourceId'>[],
    to: readonly Pick<TrackedParagraph, 'text' | 'sourceId'>[],
  ): CombineAlignment
}

export type CombineResult = {
  readonly items: readonly CombineItem[]
  readonly bytes: Uint8Array | null
  readonly commentsAdded: number
  readonly sectionsLeftOut: number
}

export type DocumentFormat = {
  readonly id: string
  read(bytes: Uint8Array): Promise<TrackedDocument>
  /** Omitted by formats that have no in-document revision marks. */
  readViews?(bytes: Uint8Array): Promise<TrackedDocumentViews>
  /** Omitted by formats whose drafts cannot be combined. */
  combine?(input: CombineInput): Promise<CombineResult>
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
