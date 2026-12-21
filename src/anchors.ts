import type { DocumentVersionMeta } from '@scribo/core'
import type { OoxmlDocument } from '@scribo/ooxml'

import { splitParagraphSentences } from './blame'
import { verifyVersionChain } from './chain'
import {
  versionAnchorSchema,
  versionEvidenceLinkSchema,
  type TrackerRefusal,
  type VersionAnchor,
  type VersionEvidenceKind,
  type VersionEvidenceLink,
  type VersionLocator,
} from './schema'

export type AnchorVerificationResult =
  | { readonly valid: true; readonly meta: DocumentVersionMeta }
  | { readonly valid: false; readonly refusal: TrackerRefusal }

export type CreateEvidenceLinkInput = {
  readonly id: string
  readonly kind: VersionEvidenceKind
  readonly anchor: VersionAnchor
  readonly createdAt: string
  readonly summary?: string
}

export function createVersionAnchor(
  documentId: string,
  meta: DocumentVersionMeta,
  locator?: VersionLocator,
): VersionAnchor {
  return versionAnchorSchema.parse({
    documentId,
    versionId: meta.versionId,
    contentHash: meta.contentHash,
    ...(locator === undefined ? {} : { locator }),
  })
}

function anchorRefusal(
  code: TrackerRefusal['code'],
  message: string,
  versionId?: string,
): TrackerRefusal {
  return {
    code,
    message,
    ...(versionId === undefined ? {} : { versionId }),
  }
}

export function verifyVersionAnchor(
  anchor: VersionAnchor,
  versions: readonly DocumentVersionMeta[],
  options: { readonly documentId?: string } = {},
): AnchorVerificationResult {
  const parsed = versionAnchorSchema.safeParse(anchor)
  if (!parsed.success) {
    return {
      valid: false,
      refusal: anchorRefusal(
        'anchor_mismatch',
        'The version anchor is malformed.',
        typeof anchor?.versionId === 'string' ? anchor.versionId : undefined,
      ),
    }
  }
  if (
    options.documentId !== undefined &&
    options.documentId !== parsed.data.documentId
  ) {
    return {
      valid: false,
      refusal: anchorRefusal(
        'anchor_mismatch',
        `The version anchor belongs to document ${parsed.data.documentId}, not ${options.documentId}.`,
        parsed.data.versionId,
      ),
    }
  }

  const report = verifyVersionChain(versions)
  if (!report.isValid) {
    return {
      valid: false,
      refusal:
        report.issues[0] ??
        anchorRefusal(
          'invalid_lineage',
          'The document version history is invalid.',
          parsed.data.versionId,
        ),
    }
  }

  const meta = report.ordered.find(
    (version) => version.versionId === parsed.data.versionId,
  )
  if (!meta) {
    return {
      valid: false,
      refusal: anchorRefusal(
        'version_not_found',
        `Version ${parsed.data.versionId} was not found in the document history.`,
        parsed.data.versionId,
      ),
    }
  }
  const metaWithDocument = meta as DocumentVersionMeta & {
    readonly documentId?: unknown
  }
  if (
    typeof metaWithDocument.documentId === 'string' &&
    metaWithDocument.documentId !== parsed.data.documentId
  ) {
    return {
      valid: false,
      refusal: anchorRefusal(
        'anchor_mismatch',
        `The version anchor belongs to document ${parsed.data.documentId}, not ${metaWithDocument.documentId}.`,
        parsed.data.versionId,
      ),
    }
  }
  if (meta.contentHash !== parsed.data.contentHash) {
    return {
      valid: false,
      refusal: anchorRefusal(
        'anchor_mismatch',
        `Version ${parsed.data.versionId} does not match the anchor content hash.`,
        parsed.data.versionId,
      ),
    }
  }
  return { valid: true, meta }
}

export function createEvidenceLink(
  input: CreateEvidenceLinkInput,
): VersionEvidenceLink {
  return versionEvidenceLinkSchema.parse({
    id: input.id,
    kind: input.kind,
    anchor: input.anchor,
    createdAt: input.createdAt,
    ...(input.summary === undefined ? {} : { summary: input.summary }),
  })
}

function paragraphText(
  paragraph: OoxmlDocument['model']['stories'][number]['paragraphs'][number],
): string {
  return paragraph.runs.map((run) => run.text).join('')
}

function locatorRefusal(
  message: string,
  versionId: string,
  locator: VersionLocator,
): TrackerRefusal {
  return {
    code: 'unresolvable_identity',
    message,
    versionId,
    ...(locator.storyPartName === undefined
      ? {}
      : { partName: locator.storyPartName }),
    ...(locator.paragraphId === undefined
      ? {}
      : { paragraphId: locator.paragraphId }),
  }
}

export function verifyAnchorLocator(
  document: OoxmlDocument,
  locator: VersionLocator,
  versionId: string,
): TrackerRefusal | null {
  const stories =
    locator.storyPartName === undefined
      ? document.model.stories
      : document.model.stories.filter(
          (story) => story.partName === locator.storyPartName,
        )
  if (locator.storyPartName !== undefined && stories.length === 0) {
    return locatorRefusal(
      `Story part ${locator.storyPartName} was not found in version ${versionId}.`,
      versionId,
      locator,
    )
  }

  let paragraph:
    OoxmlDocument['model']['stories'][number]['paragraphs'][number] | undefined
  if (locator.paragraphId !== undefined) {
    for (const story of stories) {
      paragraph = story.paragraphs.find(
        (candidate) => candidate.id === locator.paragraphId,
      )
      if (paragraph) break
    }
    if (!paragraph) {
      return locatorRefusal(
        `Paragraph ${locator.paragraphId} was not found in version ${versionId}.`,
        versionId,
        locator,
      )
    }
  }

  if (locator.sentenceIndex !== undefined) {
    const candidates =
      paragraph === undefined
        ? stories.flatMap((story) => story.paragraphs)
        : [paragraph]
    const resolved = candidates.some((candidate) =>
      splitParagraphSentences(paragraphText(candidate)).some(
        (span) => span.index === locator.sentenceIndex,
      ),
    )
    if (!resolved) {
      return locatorRefusal(
        `Sentence ${locator.sentenceIndex} was not found for the anchored locator in version ${versionId}.`,
        versionId,
        locator,
      )
    }
  }

  if (locator.startOffset !== undefined || locator.endOffset !== undefined) {
    const text =
      paragraph !== undefined
        ? paragraphText(paragraph)
        : stories
            .flatMap((story) =>
              story.paragraphs.map((candidate) => paragraphText(candidate)),
            )
            .join('\n')
    if (
      locator.startOffset !== undefined &&
      locator.startOffset > text.length
    ) {
      return locatorRefusal(
        `Start offset ${locator.startOffset} exceeds the anchored text length ${text.length} in version ${versionId}.`,
        versionId,
        locator,
      )
    }
    if (locator.endOffset !== undefined && locator.endOffset > text.length) {
      return locatorRefusal(
        `End offset ${locator.endOffset} exceeds the anchored text length ${text.length} in version ${versionId}.`,
        versionId,
        locator,
      )
    }
    if (
      locator.startOffset !== undefined &&
      locator.endOffset !== undefined &&
      locator.endOffset < locator.startOffset
    ) {
      return locatorRefusal(
        `The anchored offset range ${locator.startOffset}-${locator.endOffset} runs backwards in version ${versionId}.`,
        versionId,
        locator,
      )
    }
  }

  return null
}
