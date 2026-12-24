import {
  applyTrackedChangeDecisions,
  parseDocx,
  serialiseDocx,
  TRACKED_DECISION_MAX_IDS,
  type DocumentParagraphWire,
  type DocumentStoryWire,
  type OoxmlDocument,
} from '@scribo/ooxml'

import type {
  TrackedDocument,
  TrackedDocumentViews,
  TrackedParagraph,
  TrackedRevision,
} from '../../model'
import { toTrackedParts, toTrackedRevision, toTrackedStory } from './convert'
import { isOoxmlError } from './ooxml-error'
import { namePageFields } from './page-fields'

type Decision = 'accept' | 'reject'
type ChangeNode =
  OoxmlDocument['trackedChanges'] extends Map<string, infer Node> ? Node : never

/**
 * An inserted paragraph or row mark. Rejecting one only drops the mark, so
 * paragraph marks are joined below. A row mark holds no text, and the text in
 * the row has marks of its own.
 */
function isInsertedStructure(node: ChangeNode, action: Decision): boolean {
  return (
    action === 'reject' &&
    node.wire.kind === 'insert' &&
    node.innerFragment.trim() === ''
  )
}

function applyDecisions(
  document: OoxmlDocument,
  ids: readonly string[],
  action: Decision,
): boolean {
  try {
    applyTrackedChangeDecisions(document, ids, action)
    return true
  } catch (error) {
    if (isOoxmlError(error)) return false
    throw error
  }
}

/**
 * Applies every text-level revision mark and returns the resulting document.
 * Each pass works on a fresh parse because applying an outer mark can expose
 * nested ones and renumbers ids. One bad mark refuses a whole batch, so a
 * refused batch is halved until the offending mark is isolated and skipped.
 */
async function resolveMarks(
  bytes: Uint8Array,
  action: Decision,
): Promise<OoxmlDocument> {
  let current = bytes
  let document = await parseDocx(current)
  let skipped = 0
  let batchSize = TRACKED_DECISION_MAX_IDS
  for (;;) {
    const ids = [...document.trackedChanges.values()]
      .filter(
        (node) =>
          node.wire.undecidable === undefined &&
          !isInsertedStructure(node, action),
      )
      .slice(skipped, skipped + batchSize)
      .map((node) => node.wire.id)
    if (ids.length === 0) {
      const named = namePageFields(current)
      return named === current ? document : parseDocx(named)
    }
    if (applyDecisions(document, ids, action)) {
      const next = await serialiseDocx(document)
      document = await parseDocx(next)
      current = next
      batchSize = Math.min(batchSize * 2, TRACKED_DECISION_MAX_IDS)
      continue
    }
    document = await parseDocx(current)
    if (ids.length === 1) skipped += 1
    else batchSize = Math.floor(ids.length / 2)
  }
}

const SAVE_NOISE =
  /<w:(?:proofErr|noProof|lastRenderedPageBreak|bookmarkStart|bookmarkEnd|commentRangeStart|commentRangeEnd)\b[^>]*\/>|<w:(rPr|pPr)\s*(?:\/>|>\s*<\/w:\1>)|\sw:rsid\w*="[^"]*"/gu

/** Repeats because removing an inner element can leave its parent empty. */
function stripSaveNoise(fragment: string): string {
  const stripped = fragment.replace(SAVE_NOISE, '').trim()
  return stripped === fragment ? stripped : stripSaveNoise(stripped)
}

/**
 * Word splits runs and leaves empty property elements behind when it saves or
 * when marks are applied. Neither is a formatting change, so signatures here
 * ignore run boundaries, unlike the byte-faithful ones used between versions.
 */
function viewFormatSignature(paragraph: DocumentParagraphWire): string {
  const fragments = (items: readonly string[]) =>
    items.map(stripSaveNoise).filter((item) => item.length > 0)
  const runs: string[] = []
  for (const run of paragraph.runs) {
    if (run.text.length === 0) continue
    const signature = JSON.stringify([
      run.styleId ?? null,
      run.hyperlinkTarget ?? null,
      fragments(run.preservedXmlFragments),
    ])
    if (runs.at(-1) !== signature) runs.push(signature)
  }
  return JSON.stringify([
    paragraph.styleId ?? null,
    fragments(paragraph.preservedXmlFragments),
    runs,
  ])
}

function toViewStory(story: DocumentStoryWire, joined: ReadonlySet<string>) {
  const paragraphs: TrackedParagraph[] = []
  let carried: DocumentParagraphWire['runs'] = []
  const last = story.paragraphs.length - 1
  story.paragraphs.forEach((paragraph, index) => {
    const runs = [...carried, ...paragraph.runs]
    // Removing a paragraph mark joins the paragraph to the one after it, which
    // keeps its own properties.
    if (joined.has(paragraph.id) && index < last) {
      carried = runs
      return
    }
    carried = []
    const merged = { ...paragraph, runs }
    paragraphs.push({
      id: paragraph.id,
      ...(paragraph.sourceParaId === undefined
        ? {}
        : { sourceId: paragraph.sourceParaId }),
      text: runs.map((run) => run.text).join(''),
      ...(paragraph.styleId === undefined ? {} : { style: paragraph.styleId }),
      formatSignature: viewFormatSignature(merged),
    })
  })
  return { ...toTrackedStory(story), paragraphs }
}

async function readView(bytes: Uint8Array, action: Decision) {
  const document = await resolveMarks(bytes, action)
  const joined = new Set<string>()
  const unresolved: TrackedRevision[] = []
  for (const node of document.trackedChanges.values()) {
    if (isInsertedStructure(node, action)) {
      if (node.wire.paragraphId !== undefined) joined.add(node.wire.paragraphId)
    } else {
      unresolved.push(toTrackedRevision(node.wire))
    }
  }
  const view: TrackedDocument = {
    stories: document.model.stories.map((story) => toViewStory(story, joined)),
    changes: [],
    parts: toTrackedParts(document.model),
  }
  return { view, unresolved }
}

export async function readDocxViews(
  bytes: Uint8Array,
): Promise<TrackedDocumentViews> {
  const document = await parseDocx(bytes)
  const original = await readView(bytes, 'reject')
  const current = await readView(bytes, 'accept')
  const unresolved = new Map(
    [...original.unresolved, ...current.unresolved].map((revision) => [
      JSON.stringify([
        revision.kind,
        revision.sourceId,
        revision.author,
        revision.date,
        revision.storyId,
        revision.text,
      ]),
      revision,
    ]),
  )
  return {
    original: original.view,
    current: current.view,
    revisions: document.model.changes.map(toTrackedRevision),
    unresolved: [...unresolved.values()],
  }
}
