import { alignIdentical, alignParagraphs } from './alignment'
import { orderVerifiedSnapshots } from './chain'
import { TrackerRefusalError } from './errors'
import { docxFormat } from './formats/docx/format'
import {
  trackedParagraphId,
  type DocumentFormat,
  type TrackedParagraph,
} from './model'
import { readSnapshotDocument } from './read-snapshot'
import { TOKEN_SIMILARITY_THRESHOLD, tokenSimilarity } from './similarity'
import type { VersionSnapshot } from './storage'

/** A paragraph of one version, with what is the same in every version. */
export type TracedParagraph = {
  /**
   * The same in every version the paragraph is in, whatever happens to its
   * wording, place or id. Worked out from the history, so nothing is stored,
   * and versions saved later do not change it.
   */
  readonly identity: string
  readonly storyPartName: string
  /** Its id in this version, as in comparisons and attribution. */
  readonly paragraphId: string
  readonly text: string
  readonly firstVersionId: string
  /** The version that gave it the wording it has here. */
  readonly textVersionId: string
  /**
   * Identities of earlier paragraphs that this might be. If there are any, it
   * is treated as a new paragraph, but that is not certain.
   */
  readonly mayBe: readonly string[]
}

export type ParagraphTrace = {
  readonly versionId: string | null
  readonly paragraphs: readonly TracedParagraph[]
}

export type FollowedParagraph =
  | { readonly status: 'present'; readonly paragraph: TracedParagraph }
  | {
      readonly status: 'removed'
      readonly lastVersionId: string
      readonly removedInVersionId: string
    }
  | { readonly status: 'not_yet_added'; readonly firstVersionId: string }
  /** It may be one of these, or it may be gone or not there yet. */
  | {
      readonly status: 'uncertain'
      readonly candidates: readonly TracedParagraph[]
    }

export type TraceOptions = { readonly format?: DocumentFormat }

type Traced = TracedParagraph & { readonly source: TrackedParagraph }
type TracedVersion = {
  readonly versionId: string
  readonly contentHash: string
  readonly stories: ReadonlyMap<string, readonly Traced[]>
}

/** More pairs than this and the paragraphs are not all compared. */
const MAX_COMPARED_PAIRS = 250_000

const isBlank = (text: string) => text.trim() === ''

/** Adds to a map from key to item, giving up on keys that occur twice. */
function indexOnce<T>(items: readonly T[], key: (item: T) => string | null) {
  const found = new Map<string, T | null>()
  for (const item of items) {
    const value = key(item)
    if (value !== null) found.set(value, found.has(value) ? null : item)
  }
  return found
}

function traceStory(input: {
  readonly storyPartName: string
  readonly versionId: string
  readonly identical: boolean
  readonly baseline: readonly Traced[]
  /** The last state of each paragraph this story has ever had. */
  readonly known: Map<string, Traced>
  readonly paragraphs: readonly TrackedParagraph[]
}): readonly Traced[] {
  const { storyPartName, versionId, baseline, known, paragraphs } = input
  const { matches, matchedFrom } = (
    input.identical ? alignIdentical : alignParagraphs
  )(
    baseline.map(({ source }) => source),
    paragraphs,
  )
  const earlierOf = new Map(
    matches.map(({ fromIndex, toIndex }) => [toIndex, baseline[fromIndex]!]),
  )

  // One that was removed before this version's baseline may have come back.
  const inBaseline = new Set(baseline.map(({ identity }) => identity))
  const gone = [...known.values()].filter(
    ({ identity }) => !inBaseline.has(identity),
  )
  const goneById = indexOnce(gone, ({ source }) => source.sourceId ?? null)
  const goneByText = indexOnce(gone, ({ text }) =>
    isBlank(text) ? null : text,
  )
  const unmatched = paragraphs.flatMap((paragraph, index) =>
    earlierOf.has(index) ? [] : [{ paragraph, index }],
  )
  const newByText = indexOnce(unmatched, ({ paragraph }) => paragraph.text)
  const back = new Set<string>()
  for (const { paragraph, index } of unmatched) {
    const sameId = goneById.get(paragraph.sourceId ?? '')
    const sameText = newByText.get(paragraph.text)
      ? goneByText.get(paragraph.text)
      : undefined
    const returned =
      sameId &&
      (sameId.text === paragraph.text ||
        tokenSimilarity(sameId.text, paragraph.text) >=
          TOKEN_SIMILARITY_THRESHOLD)
        ? sameId
        : sameText
    if (!returned || back.has(returned.identity)) continue
    back.add(returned.identity)
    earlierOf.set(index, returned)
  }

  const lost = baseline.filter((_, index) => !matchedFrom.has(index))
  const compareAll = lost.length * unmatched.length <= MAX_COMPARED_PAIRS
  const mayBe = (text: string) => [
    ...new Set(
      lost
        .filter(
          (earlier) =>
            !compareAll ||
            earlier.text === text ||
            tokenSimilarity(earlier.text, text) >= TOKEN_SIMILARITY_THRESHOLD,
        )
        .flatMap(({ identity, mayBe: before }) => [identity, ...before]),
    ),
  ]

  return paragraphs.map((source, index) => {
    const earlier = earlierOf.get(index)
    const { text } = source
    const traced: Traced = {
      identity:
        earlier?.identity ?? JSON.stringify([versionId, storyPartName, index]),
      storyPartName,
      paragraphId: trackedParagraphId(source, index),
      text,
      firstVersionId: earlier?.firstVersionId ?? versionId,
      textVersionId: earlier?.text === text ? earlier.textVersionId : versionId,
      mayBe: earlier ? earlier.mayBe : mayBe(text),
      source,
    }
    return traced
  })
}

async function traceVersions(
  snapshots: readonly VersionSnapshot[],
  options: TraceOptions,
): Promise<readonly TracedVersion[]> {
  const format = options.format ?? docxFormat
  const versions: TracedVersion[] = []
  const known = new Map<string, Map<string, Traced>>()
  for (const snapshot of await orderVerifiedSnapshots(snapshots)) {
    const { versionId, contentHash, restoredFromVersionId } = snapshot.meta
    const document = await readSnapshotDocument(snapshot, format)
    const baseline =
      restoredFromVersionId === undefined
        ? versions.at(-1)
        : versions.find(
            (version) => version.versionId === restoredFromVersionId,
          )
    const stories = new Map<string, readonly Traced[]>()
    for (const story of document.stories) {
      const everything = known.get(story.id) ?? new Map<string, Traced>()
      known.set(story.id, everything)
      const traced = traceStory({
        storyPartName: story.id,
        versionId,
        identical: baseline?.contentHash === contentHash,
        baseline: baseline?.stories.get(story.id) ?? [],
        known: everything,
        paragraphs: story.paragraphs,
      })
      for (const paragraph of traced)
        everything.set(paragraph.identity, paragraph)
      stories.set(story.id, traced)
    }
    versions.push({ versionId, contentHash, stories })
  }
  return versions
}

const paragraphsOf = (version: TracedVersion): readonly TracedParagraph[] =>
  [...version.stories.values()].flat().map(({ source: _, ...rest }) => rest)

/** What each paragraph of the last of these versions has been until then. */
export async function traceVersionChain(
  snapshots: readonly VersionSnapshot[],
  options: TraceOptions = {},
): Promise<ParagraphTrace> {
  const latest = (await traceVersions(snapshots, options)).at(-1)
  return {
    versionId: latest?.versionId ?? null,
    paragraphs: latest ? paragraphsOf(latest) : [],
  }
}

/** Finds a paragraph of one version in another, before or after it. */
export async function followInVersionChain(
  snapshots: readonly VersionSnapshot[],
  input: {
    readonly versionId: string
    readonly paragraphId: string
    readonly storyPartName?: string
    readonly toVersionId: string
  },
  options: TraceOptions = {},
): Promise<FollowedParagraph> {
  const versions = await traceVersions(snapshots, options)
  const at = (versionId: string) => {
    const index = versions.findIndex((item) => item.versionId === versionId)
    if (index >= 0) return index
    throw new TrackerRefusalError(
      'version_not_found',
      `Version ${versionId} was not found in the document history.`,
      { versionId },
    )
  }
  const from = at(input.versionId)
  const to = at(input.toVersionId)
  const found = paragraphsOf(versions[from]!).filter(
    ({ paragraphId, storyPartName }) =>
      paragraphId === input.paragraphId &&
      (input.storyPartName === undefined ||
        storyPartName === input.storyPartName),
  )
  const [origin] = found
  if (!origin || found.length > 1) {
    throw new TrackerRefusalError(
      origin ? 'ambiguous_identity' : 'unresolvable_identity',
      origin
        ? `Paragraph ${input.paragraphId} occurs more than once in version ${input.versionId}.`
        : `Paragraph ${input.paragraphId} was not found in version ${input.versionId}.`,
      { versionId: input.versionId, paragraphId: input.paragraphId },
    )
  }

  const target = paragraphsOf(versions[to]!)
  const paragraph = target.find(({ identity }) => identity === origin.identity)
  if (paragraph) return { status: 'present', paragraph }
  const candidates = target.filter(
    ({ identity, mayBe }) =>
      mayBe.includes(origin.identity) || origin.mayBe.includes(identity),
  )
  if (candidates.length > 0) return { status: 'uncertain', candidates }
  const holds = (version: TracedVersion) =>
    [...version.stories.values()].some((story) =>
      story.some(({ identity }) => identity === origin.identity),
    )
  if (at(origin.firstVersionId) > to) {
    return { status: 'not_yet_added', firstVersionId: origin.firstVersionId }
  }
  let last = to
  while (!holds(versions[last]!)) last -= 1
  return {
    status: 'removed',
    lastVersionId: versions[last]!.versionId,
    removedInVersionId: versions[last + 1]!.versionId,
  }
}
