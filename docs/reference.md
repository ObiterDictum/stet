# Stet reference

Stet is a headless, UI-agnostic layer for preserving and explaining how a
document evolves across versions. It builds on immutable content-addressed
snapshots stored through the `VersionStore` a host supplies and adds linear history verification, semantic
comparison, paragraph and sentence attribution, restore-as-new-version, version
anchors, and evidence links.

Every operation either returns structured verified output or fails with a typed
`TrackerRefusalError`. The tracker never guesses authorship, silently drops an
unrecognised construct, rewrites an earlier version, or silently retargets a
write to a newer version.

Comparison, attribution, anchors, storage, errors and the React controller know
nothing of any one document format or host. Only `src/formats/docx` uses a Word
package (`@scribo/ooxml`, which needs no editor), only `src/node` uses Node and only `src/react` uses
React. `scripts/check-boundaries.mjs` enforces this.

## 1. Overview and Goals

- **Immutable content-addressed versions.** Each version stores exact
  document bytes and a SHA-256 `contentHash` over those bytes. Stored bytes and metadata
  are never mutated after append.
- **Strictly linear append-only history.** Every document has one root version
  and one ordered chain of versions. Saving and restoring only append.
- **Semantic comparison.** Compare any two snapshots or store-held versions
  for paragraph text and formatting changes, table structure counts,
  tracked-change metadata, and changed non-story parts.
- **Paragraph and sentence attribution.** Walk the verified chain from oldest to
  latest and explain which version or tracked change introduced current
  content.
- **Restore as a new version.** Restoring an earlier version copies its bytes
  and `contentHash` into a newly appended version, preserving a full audit
  trail.
- **Version anchors and evidence links.** An anchor binds a document version,
  its `contentHash`, and an optional locator to immutable content.
- **History receipts.** A portable receipt binds a version to a running SHA-256
  digest of the version metadata chain from the root through that version, so
  rewriting earlier history consistently is detectable.
- **Milestones and final versions.** Named, append-only markers attach to
  document versions. Marking the latest version final locks tracker saves and
  restores for that document.
- **Explicit refuse-over-guess semantics.** Invalid lineage, package failures,
  integrity failures, stale writes, ambiguous identities, and unsupported
  constructs produce typed refusals or explicit unresolved markers.
- **UI-agnostic integration.** The tracker has no React, DOM, HTTP, auth, or
  database dependency. Hosts supply persistence and identity context and own all
  product surfaces.

## 2. Package Architecture

| Entry           | What it holds                                                     |
| --------------- | ----------------------------------------------------------------- |
| `stet`          | The tracker, its schemas, storage interfaces and in-memory stores |
| `stet/docx`     | `docxFormat`, which reads and combines Word documents             |
| `stet/markdown` | `markdownFormat`, which reads Markdown                            |
| `stet/react`    | `useHistoryTracker`, a headless hook and controller               |

### `stet`: `schema.ts`

Strict Zod schemas and inferred types with no DOM, React, Node, auth, or
database dependencies:

- `VersionHash` / `versionHashSchema` — lowercase hexadecimal SHA-256 digest.
- `VersionLocator` / `versionLocatorSchema` — optional `storyPartName`,
  `paragraphId`, `sentenceIndex`, `startOffset`, and `endOffset`. Offsets are
  non-negative integers and `endOffset` cannot precede `startOffset`.
- `VersionAnchor` / `versionAnchorSchema` — `documentId`, `versionId`,
  `contentHash`, and optional `locator`.
- `VersionEvidenceKind` / `versionEvidenceKindSchema` — one of `verify`,
  `redact`, `agent`, `comment`, or `audit`.
- `VersionEvidenceLink` / `versionEvidenceLinkSchema` — `id`, `kind`, `anchor`,
  offset-aware ISO `createdAt`, and optional bounded `summary`.
- `VersionLineage` / `versionLineageSchema` — the lineage fields the tracker
  reads (`baseVersionId` and `versionId`) with extra fields preserved, so a
  host's own lineage passes through unchanged.
- `DocumentVersionMetaWire` / `documentVersionMetaSchema` — `versionId`,
  `parentVersionId`, `contentHash`, `authorId`, `authorName`, `createdAt`,
  `reason`, optional `lineage`, optional `documentId`, optional
  `versionNumber`, and optional `restoredFromVersionId`.
- `HistoryReceipt` / `historyReceiptSchema` — strict receipt shape `version`
  (`1`), `documentId`, `versionId`, 1-based `versionCount`, `contentHash`,
  `historyDigest`, and offset-aware ISO `issuedAt`.
- `Milestone` / `milestoneSchema` — strict milestone shape `id`, `documentId`,
  `versionId`, trimmed 1–120 character `label`, nullable `note` of at most 2000
  characters, `final`, `authorId`, `authorName`, `createdAt`, and embedded
  `receipt`.
- `TrackerRefusalCode` / `trackerRefusalCodeSchema` — closed refusal code union.
- `TrackerRefusal` / `trackerRefusalSchema` — `code`, non-empty `message`, and
  optional `versionId`, `partName`, `paragraphId`, and `detail`.

The tracker schemas own shapes only. They do not hash, parse packages, persist,
or resolve identities.

### `stet`: `storage.ts` persistence seam ownership

`stet` owns the storage interface and its supporting types:

- `VersionMeta` — `versionId`, `parentVersionId`, `contentHash`, `authorId`,
  `authorName`, `createdAt`, `reason`, optional `lineage`, and optional
  `restoredFromVersionId` for restore provenance.
- `VersionSnapshot` — `{ meta, bytes }`.
- `SaveVersionInput` — `documentId`, `baseVersionId` (`null` for the initial
  version), `bytes`, `reason`, optional `lineage`, `authorId`, and `authorName`.
- `RestoreVersionInput` — `documentId`, `targetVersionId`, `reason`, optional
  `authorId`, `authorName`, and `expectedBaseVersionId`.
- `VersionStore` — `loadVersion(documentId, versionId?)` (defaults to the latest
  version when `versionId` is omitted), `saveVersion`, `listVersions`, and
  `restoreVersion`.
- `VersionStoreError` — typed storage error with code `document_not_found`,
  `version_not_found`, or `stale_base_version`.
- `isVersionStoreErrorLike(error)` — recognises a `VersionStoreError` or any
  `Error` carrying one of those codes, so a host
  can throw its own.
- `InMemoryVersionStoreOptions` and `createInMemoryVersionStore(options?)` —
  append-only in-memory store with configurable author defaults, clock, hash
  function (defaulting to `sha256Hex`), and version ID allocator. It returns
  defensive copies, records `restoredFromVersionId` on restores, and enforces
  `expectedBaseVersionId` atomically.

### `stet`: isolated tracker orchestration

The main entry has no React, DOM, HTTP, auth, database, or Node-specific
dependency. Its top-level exports, grouped by module, are:

- `schema.ts` — strict Zod schemas and inferred types `VersionHash`,
  `versionHashSchema`, `VersionLocator`, `versionLocatorSchema`,
  `VersionAnchor`, `versionAnchorSchema`, `VersionEvidenceKind`,
  `versionEvidenceKindSchema`, `VersionEvidenceLink`,
  `versionEvidenceLinkSchema`, `VersionLineage`, `versionLineageSchema`,
  `DocumentVersionMetaWire`, `documentVersionMetaSchema`, `TrackerRefusalCode`,
  `trackerRefusalCodeSchema`, `TrackerRefusal`, and `trackerRefusalSchema`.
- `storage.ts` — `VersionMeta`, `VersionSnapshot`, `SaveVersionInput`,
  `RestoreVersionInput`, `VersionStore`, `VersionStoreError`,
  `isVersionStoreErrorLike`, `VersionStoreErrorCode`, `VersionStoreErrorLike`,
  `InMemoryVersionStoreOptions`, and `createInMemoryVersionStore`.
- `model.ts` — the neutral document model types `TrackedDocument`,
  `TrackedStory`, `TrackedParagraph`, `TrackedTable`, `TrackedRevision`,
  `TrackedRevisionKind`, `TrackedRevisionElementName`,
  `TrackedRevisionUndecidable`, and `TrackedPart`, together with
  `DocumentFormat`, `DocumentFormatError`, and `trackedParagraphId`.
- `errors.ts` — `TrackerRefusalError`, `isTrackerRefusalError`,
  `toTrackerRefusalError`, `asTrackerRefusalError`, and the
  `TrackerRefusalContext` type.
- `canonical-json.ts` — `canonicalJson`, a deterministic JSON serialiser with
  object keys sorted recursively and no whitespace.
- `receipts.ts` — `HISTORY_DIGEST_DOMAIN`, `historyDigestEntry`,
  `chainHistoryDigest`, `computeHistoryDigest`, `parseHistoryReceipt`,
  `verifyReceiptAgainstVersions`, and the types `HistoryDigestEntry`,
  `HistoryDigest`, `HistoryReceiptShapeResult`, and
  `HistoryReceiptCheckResult`.
- `milestones.ts` — the append-only `MilestoneStore` interface and
  `createInMemoryMilestoneStore`.
- `chain.ts` — `sha256Hex`, `verifySnapshotIntegrity`, `verifyVersionChain`,
  `assertValidVersionChain`, `getVersionAncestry`, and `VersionChainReport`.
- `compare.ts` — `compareDocuments`, `compareVersionSnapshots`, and the types
  `ComparisonChangeKind`, `TextDeltaSegment`, `ParagraphAlignment`,
  `ParagraphComparison`, `TableComparison`, `AttributedChange`,
  `VersionComparisonSummary`, `VersionComparison`, `CompareVersionsOptions`,
  `CompareDocumentsOptions`, and `CompareOoxmlDocumentsOptions`.
- `blame.ts` — `splitParagraphSentences`, `blameVersionChain`, and the types
  `SentenceSpan`, `BlameChangeSource`, `AttributionRecord`, `SentenceBlame`,
  `ParagraphBlame`, `BlamedVersion`, `DocumentBlame`, and `BlameOptions`.
- `anchors.ts` — `createVersionAnchor`, `verifyVersionAnchor`,
  `verifyAnchorLocator`, `createEvidenceLink`, `AnchorVerificationResult`, and
  `CreateEvidenceLinkInput`.
- `tracker.ts` — `createHistoryTracker` and the types `HistoryListing`,
  `HistoryTrackerOptions`, `SaveTrackedVersionInput`,
  `RestoreTrackedVersionInput`, `RestoreResult`, `AddMilestoneInput`,
  `HistoryReceiptVerificationResult`, and `DocumentHistoryTracker`.

`stet/docx` and `stet/markdown` export:

- `formats/docx` — `toTrackedDocument`, `docxFormat`,
  `compareOoxmlDocuments`, `verifyOoxmlAnchorLocator`, and `isOoxmlError`.
- `formats/markdown` — `markdownFormat` and `parseMarkdown`.

`verifyVersionChain`, `createVersionAnchor`, `verifyVersionAnchor`,
`verifyAnchorLocator`, `verifyOoxmlAnchorLocator`, `compareDocuments`,
`compareOoxmlDocuments`, `toTrackedDocument`, `parseMarkdown`,
`createEvidenceLink`, and `splitParagraphSentences` are synchronous.
Persistence-backed operations, document format reading, snapshot parsing,
`compareVersionSnapshots`, `blameVersionChain`, and `sha256Hex` are
asynchronous.

`createHistoryTracker(store: VersionStore, options)` takes `{ format:
DocumentFormat, milestones?: MilestoneStore, drafts?: DraftStore, now?: () =>
string, nextMilestoneId?: () => string }` and returns a
`DocumentHistoryTracker`:

```ts
interface DocumentHistoryTracker {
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
  traceParagraphs(
    documentId: string,
    versionId?: string,
    options?: TraceOptions,
  ): Promise<ParagraphTrace>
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
  reviewReturnedDraft(
    input: ReviewReturnedDraftInput,
  ): Promise<ReturnedDraftReview>
}
```

`HistoryListing` contains `documentId`, ordered `versions`, `rootVersionId`,
`latestVersionId`, `isValid`, `issues`, `report`, and `milestones`. For an
existing document, `listHistory` returns an invalid report instead of throwing
on chain issues; methods that require a valid chain (`getAncestry`,
`loadVerifiedVersion`, `restoreVersion`, `compareVersions`, `blameVersion`)
throw the first chain issue as a `TrackerRefusalError`. `milestones` is empty
when no milestone store is configured. When a milestone store is configured,
`listHistory` verifies each milestone's embedded receipt; a failure adds a
`history_rewritten` issue and makes `isValid` false without throwing.

`SaveTrackedVersionInput` contains `documentId`, `baseVersionId`, `bytes`,
`reason`, optional `lineage`, `authorId`, and `authorName`.

### `stet/react`: optional headless hook and controller

`stet/react` exports `useHistoryTracker` and
`createHistoryTrackerController` over a `DocumentHistoryTracker`, along with the types
`HistoryTrackerStatus`, `HistoryTrackerState`, `RestoreHistoryInput`,
`HistoryTrackerController`, `HistoryTrackerControllerOptions`,
`UseHistoryTrackerOptions`, and `UseHistoryTrackerResult`. React is an optional
peer dependency of `stet`, and the main `stet` entry does
not import React.

- `HistoryTrackerController` exposes `getState`, `subscribe`, `refresh`,
  `compare`, `loadBlame`, `restore`, `verifyAnchor`, `addMilestone`,
  `getReceipt`, `verifyReceipt`, and `clearError`.
- `HistoryTrackerState` holds `status` (`idle`, `loading`, `ready`, or `error`),
  `history`, `comparison`, `blame`, `milestones` (from the latest history
  listing), and `error`.
- Each operation kind has its own sequence counter so concurrent operations
  never cancel each other. Superseded same-kind responses do not overwrite newer
  state.
- Once `restore` succeeds, a newer concurrent operation cannot make it return
  null. Only the follow-up history reload is guarded against a newer `refresh`
  so stale history never overwrites newer state.
- Expected tracker, storage, and format errors are normalised into
  `state.error`. Unexpected runtime errors clear the loading state and are
  rethrown rather than masked as refusals.
- `useHistoryTracker` accepts `{ documentId, tracker }` and returns state plus
  bound actions via `useSyncExternalStore`. Keep the same tracker between
  renders. It renders no markup.

## 3. Document formats

The tracker's comparison, blame, and anchor analysis operates on a small
format-neutral model defined in `model.ts`:

- `TrackedDocument` contains `stories`, `changes`, and `parts`.
- `TrackedStory` has an opaque stable `id`, a `kind`, `paragraphs`, and
  `tables`. A `TrackedParagraph` carries an optional document-local `id`, an
  optional cross-version `sourceId`, `text`, optional `style`, and an opaque
  `formatSignature` whose equal value means equal formatting. A `TrackedTable`
  carries `content`, `rowCount`, and `cellCount`.
- `TrackedRevision` describes an in-document revision mark with `id`, `kind`
  (`insert`, `delete`, `move`, or `property`), optional `sourceElement`
  (`ins`, `del`, `moveFrom`, `moveTo`, `rPrChange`, or `pPrChange`), optional
  `sourceId`, `author`, `date`, `storyId`, optional `paragraphId` and `runId`,
  `text`, optional `undecidable`, and optional move or property metadata.
- `TrackedPart` reduces each non-story part to a `name` and an opaque canonical
  `signature`, so changed non-story parts are reported by name.

A `DocumentFormat` is `{ id, read(bytes): Promise<TrackedDocument> }`, with
optional `readViews` and `combine` for returned drafts (section 11). Format
readers throw `DocumentFormatError` when bytes cannot be read; the tracker maps
that failure to the `invalid_package` refusal.

Two converters ship with the tracker:

- `docxFormat` (under `formats/docx/`) uses the Word parser and maps stories,
  paragraphs, tables, tracked revisions, and non-story parts into the neutral
  model. `toTrackedDocument` exposes the pure Word-to-neutral conversion, and
  `compareOoxmlDocuments` and `verifyOoxmlAnchorLocator` take parsed Word
  documents. Word formatting signatures,
  tracked-change metadata, and non-story part canonical signatures reproduce the
  existing Word behaviour.
- `markdownFormat` (under `formats/markdown/`) is a small dependency-free
  converter for UTF-8 Markdown. It produces one `body` story with no ids, no
  tables, no revisions, and no non-story parts. Blank-line-separated blocks
  become paragraphs; ATX headings become `heading1` to `heading6` paragraphs
  with markers stripped; list items become `list` paragraphs; fenced code
  blocks become one `code` paragraph.

`createHistoryTracker` needs a `format`, and so do the functions that read
document bytes themselves: `compareVersionSnapshots`, `blameVersionChain` and
`traceVersionChain`. `compareVersions` and `blameVersion` on a tracker accept
another `format` for one call.

## 4. Data Model and Linear Append-Only Invariants

A snapshot is `{ meta, bytes }`, where bytes are the exact immutable `.docx`
bytes and `meta` follows the version metadata shape. `versionId` identifies a
version and is never reused. `contentHash` identifies content, so two distinct
versions can legitimately share a hash, such as after restoring identical
content.

The tracker copies caller-supplied bytes and treats stored bytes as immutable.
Before using a snapshot for comparison, blame, restore, or anchor verification,
the tracker recomputes SHA-256 over its bytes and compares the result with
`meta.contentHash`.

### Linear history invariants

1. **Single root.** Exactly one version has `parentVersionId: null`; every
   other version names an existing version as parent.
2. **Immediate predecessor linkage.** Exactly one child per version, in one
   strictly linear chain. Cycles, forks, and orphans are invalid.
3. **Order derived from links.** Oldest-to-latest order comes from parent links,
   not input array order or timestamps.
4. **Unique version IDs.** Duplicate IDs produce `version_id_conflict`.
5. **Lineage consistency.** When `lineage` is present, `lineage.baseVersionId`
   must equal `parentVersionId` and `lineage.versionId` must equal
   `versionId`.
6. **Valid restore provenance.** When `restoredFromVersionId` is present, it
   must name an existing earlier version in the same chain; it cannot name
   itself or a later version.
   A copy may leave versions out, if the version after them says so in
   `leftOutBefore`; rules 2 and 6 then allow for those that are missing.
7. **Append-only storage.** Saving and restoring append a new version and never
   mutate or remove earlier metadata or bytes.

The host storage layer is responsible for enforcing append-only writes
atomically. The tracker independently verifies the resulting chain.

### `verifyVersionChain`

```ts
verifyVersionChain(versions: readonly VersionMeta[]): VersionChainReport
```

`verifyVersionChain` is a synchronous pure function. It performs no I/O and
does not hash bytes. `VersionChainReport` contains `isValid`, `rootVersionId`,
`latestVersionId`, `ordered`, and `issues`.

- An empty array is valid: `{ isValid: true, rootVersionId: null,
latestVersionId: null, ordered: [], issues: [] }`.
- Structural problems produce `invalid_lineage` issues; duplicate IDs produce
  `version_id_conflict`.
- `ordered` is derived from parent links, even when the input is unsorted.
- Missing documents are not represented by an empty input here; store calls
  throw `VersionStoreError('document_not_found')` or a compatible host error,
  which tracker methods convert to a `document_not_found` refusal.

Companion chain helpers:

- `assertValidVersionChain(versions)` returns the ordered chain or throws a
  `TrackerRefusalError` built from the first issue.
- `getVersionAncestry(versions, versionId)` returns the ordered slice from the
  root through `versionId`, and throws `version_not_found` when unknown.
- `sha256Hex(bytes)` returns a lowercase hexadecimal SHA-256 digest.
- `verifySnapshotIntegrity(snapshot)` is async and throws `integrity_mismatch`
  when bytes do not hash to `meta.contentHash`.

### Optimistic concurrency

- On save, the initial version passes `baseVersionId: null`; every later save
  must pass the current latest version ID. A mismatch is refused with
  `stale_base_version`; nothing is overwritten or retargeted.
- The tracker also refuses a save whose `lineage.baseVersionId` disagrees with
  the requested `baseVersionId` with `invalid_lineage`.
- On restore, `expectedBaseVersionId` is optional but should be supplied by
  interactive hosts. When supplied and stale, the restore is refused with
  `stale_base_version` before any append. Adapters must enforce the same check
  atomically.
- A conflict never discards the writer's bytes. The host chooses whether to
  surface the conflict, reload, or retry against the newer latest version.

## 5. Restore as New Version

`tracker.restoreVersion(input: RestoreTrackedVersionInput)` appends a new latest
version whose bytes and `contentHash` match the target version.

`RestoreTrackedVersionInput` accepts `documentId`, `targetVersionId`, `reason`,
optional `authorId`, optional `authorName`, optional `expectedBaseVersionId`,
and the identical-content refusal flags `refuseIdenticalContent` and
`refuseIfIdentical` (treated equivalently).

`RestoreResult` contains `meta`, `targetVersionId`, `restoredFromVersionId`,
`previousLatestVersionId`, `identical`, and `identicalContent`.

Flow:

1. List and verify the chain. Unknown target raises `version_not_found`; a
   missing document raises `document_not_found`.
2. If `expectedBaseVersionId` is supplied and differs from the latest version
   ID, raise `stale_base_version` before any write.
3. Load the target snapshot and verify that its metadata matches the chain and
   that its bytes hash to `contentHash`; corruption raises `integrity_mismatch`.
4. Compare the target `contentHash` with the latest version's `contentHash` to
   determine `identicalContent`.
5. If identical and either refusal flag is true, raise `identical_content` and
   append nothing.
6. Otherwise call `store.restoreVersion(...)`. The store copies the target
   bytes, reuses the target `contentHash`, assigns a fresh `versionId`, points
   `parentVersionId` at the previous latest version, and records
   `restoredFromVersionId` naming the target.
7. Validate returned metadata: reused ID raises `version_id_conflict`; wrong
   parent or wrong `restoredFromVersionId` raises `invalid_lineage`; wrong
   `contentHash` raises `integrity_mismatch`.

Metadata for all prior versions stays untouched. By default an
identical-content restore appends a new version and reports `identicalContent:
true`; when refusal is requested it appends nothing.

## 6. Semantic Compare API

```ts
compareDocuments(
  fromDocument: TrackedDocument,
  toDocument: TrackedDocument,
  options?: CompareDocumentsOptions,
): VersionComparison

compareOoxmlDocuments(
  fromDoc: OoxmlDocument,
  toDoc: OoxmlDocument,
  options?: CompareOoxmlDocumentsOptions,
): VersionComparison

compareVersionSnapshots(
  fromSnapshot: VersionSnapshot,
  toSnapshot: VersionSnapshot,
  options?: CompareVersionsOptions,
): Promise<VersionComparison>

tracker.compareVersions(
  documentId: string,
  fromVersionId: string,
  toVersionId: string,
  options?: CompareVersionsOptions,
): Promise<VersionComparison>
```

`CompareVersionsOptions` accepts `{ strict?: boolean, format?: DocumentFormat }`.
`CompareDocumentsOptions` and `CompareOoxmlDocumentsOptions` add optional
`fromVersionId`, `toVersionId`, `fromContentHash`, `toContentHash`, and
`byteIdentical`.

`compareDocuments` compares two neutral documents. `compareOoxmlDocuments` is a
thin Word wrapper that converts both parsed documents with `toTrackedDocument`
before calling `compareDocuments`. `compareVersionSnapshots` verifies both
snapshot hashes, reads both documents through `options.format ?? docxFormat`,
short-circuits byte-identical snapshots, and reports both version IDs and
content hashes. `compareVersions` verifies the store's linear chain, loads
both verified versions, and delegates to snapshot comparison with the tracker's
configured format. Comparison is directional: `from` is before and `to` is
after. Comparison never mutates snapshots or persistence.

### Result shape

`VersionComparison` contains:

- optional `fromVersionId`, `toVersionId`, `fromContentHash`, `toContentHash`;
- `paragraphs: readonly ParagraphComparison[]`;
- `tables: readonly TableComparison[]`;
- `attributedChanges: readonly AttributedChange[]` — tracked changes present in
  either snapshot, including from-only changes and target-introduced changes;
- `nonStoryChanges: readonly string[]` — names of differing non-story sections,
  among `styles`, `numbering`, `relationships`, `comments`, `markings`, and
  `preservedXmlFragments`;
- `refusals: readonly TrackerRefusal[]` — non-strict notices for undecidable
  tracked changes;
- `summary` — paragraph counts (`totalParagraphs`, `unchanged`, `added`,
  `removed`, `modified`, `reformatted`), table counts (`total`, `unchanged`,
  `added`, `removed`, `modified`), `trackedChanges`, and `refusals`;
- `equal` — true only when there are no paragraph or table added/removed/
  modified/reformatted/moved/renumbered changes, no refusals, no changed non-story sections, and
  no tracked changes introduced in the target or removed from it.

### Paragraphs, tables, and tracked changes

`ParagraphComparison` reports `kind` (`unchanged`, `added`, `removed`,
`modified`, or `reformatted`), `storyPartName`, `paragraphId`,
`fromParagraphId`, `toParagraphId`, optional `sourceParaId`, `text`, `fromText`,
`toText`, optional `fromStyleId`/`toStyleId`, `formatChanged`, `deltas`, and
`alignment` (`source_para_id`, `text`, `similarity`, or `none`).

- `deltas` are ordered token-level segments with `kind` `unchanged`, `added`,
  or `removed`.
- Paragraphs align by unique `sourceParaId` first, then by unique text.
  Ambiguous duplicates are not matched and are reported as added and removed,
  except that a blank paragraph is paired with the blank one that comes after
  the same paragraph.
- An id gives way when its paragraphs share less than half their wording and
  the wording clearly went elsewhere: the exact text is found once in the other
  version, or a neighbour without a matching id is much closer. In Word the id
  belongs to the paragraph mark, so the second part of a split paragraph keeps
  it however short it is, and moved or pasted text gets a new one.
- Paragraphs still unmatched are then compared conservatively within each
  order-preserving gap between existing anchors, so similarity matches never
  cross an anchor. Similarity is the multiset Dice coefficient over normalized
  word tokens. Multi-paragraph gaps require similarity of at least `0.5`; a
  gap with exactly one unmatched paragraph on each side accepts similarity of
  at least `0.3`, or at the same position with the same paragraph style when
  the paragraphs are non-empty and share at least one token. Equally good
  candidate matches are left unmatched rather than guessed. Similarity-paired
  paragraphs use `alignment: 'similarity'`; changed text is `modified` with
  the same word deltas, and formatting rules are unchanged.
- What is still unmatched is compared across anchors, to find paragraphs that
  were moved and reworded at once. This takes at least six words, similarity of
  at least `0.7`, and no other candidate within `0.1` on either side.
- `moved: true` marks a matched paragraph that is out of its earlier order,
  whatever its `kind`: one that was only moved is `unchanged` and `moved`. As
  few paragraphs are marked as explain the new order; where two changed places,
  the one that kept its `sourceParaId` is taken to have stayed. Blank paragraphs
  are never marked.
- `fromNumber` and `toNumber` are the clause number in each version: the
  automatic number, as the editor shows it, or one typed at the start with
  closing punctuation or a tab (`4.`, `(a)`). Bullets are left out.
  `renumbered: true` marks a matched paragraph where the two differ. An
  automatic number is not wording, so a clause that only has a new number is
  `unchanged` and `renumbered`; a typed one is wording, so it is `modified`.
- `summary.moved` and `summary.renumbered` count these. They are also in the
  counts by `kind`. Two versions are not `equal` if either is above zero.
- Formatting changes compare paragraph style, paragraph preserved XML, and run
  style, hyperlink, and preserved XML signatures. A node with only formatting
  changes is `reformatted`; a node with text and formatting changes is
  `modified` with `formatChanged: true`. Detailed run-level and property-level
  objects are not emitted.

`TableComparison` reports `kind` (`unchanged`, `added`, `removed`, or
`modified`), `storyPartName`, `fromTableIndex`, `toTableIndex`, `fromXml`,
`toXml`, `fromRowCount`, `toRowCount`, `fromCellCount`, and `toCellCount`.
Tables are compared at preserved table XML, row-count, and cell-count
granularity. Deep cell-level table diffing remains a future extension.

`AttributedChange` reports `id`, `kind`, `elementName`, optional lexical
`author`, `date`, and `ooxmlId` from OOXML, `storyPartName`, optional
`paragraphId` and `runId`, `text`, optional `undecidable`, `introducedInTarget`,
and optional `removedFromTarget: true` for from-only changes. Tracked-change
metadata is preserved from markup without normalisation or inference.

Undecidable tracked changes produce an `unsupported_construct` refusal, or
`missing_property_snapshot` when the undecidable cause is
`missing-property-snapshot`. In non-strict mode they are recorded in `refusals`
and counted in `summary.refusals`; in `strict` mode the first one throws a
`TrackerRefusalError`. OOXML parse failures raise `invalid_package` with the
offending `versionId`. Unexpected runtime errors propagate unchanged.

Limitations: the comparator reports non-story differences only as section names
and does not yet produce full package-part XML diffs; table diffs are not
cell-level.

## 7. Attribution / Blame API

```ts
splitParagraphSentences(text: string): readonly SentenceSpan[]

blameVersionChain(
  snapshots: readonly VersionSnapshot[],
  options?: BlameOptions,
): Promise<DocumentBlame>

tracker.blameVersion(
  documentId: string,
  versionId?: string,
  options?: BlameOptions,
): Promise<DocumentBlame>

tracker.blameParagraph(
  documentId: string,
  versionId: string | undefined,
  paragraphId: string,
  options?: BlameOptions,
): Promise<ParagraphBlame>

tracker.blameSentence(
  documentId: string,
  versionId: string | undefined,
  paragraphId: string,
  sentenceIndex: number,
  options?: BlameOptions,
): Promise<SentenceBlame>
```

`BlameOptions` accepts `{ strict?: boolean, format?: DocumentFormat }`.
`blameVersion` defaults to the latest version and uses the tracker's configured
format (defaulting to `docxFormat`). `blameParagraph` and `blameSentence` apply
the same blame walk and refuse a missing paragraph or sentence with
`unresolvable_identity`.

`splitParagraphSentences` is synchronous and returns ordered `SentenceSpan`
values with `index`, trimmed `text`, `startOffset`, and `endOffset`. It splits on
sentence punctuation followed by whitespace or end of text, handling common
abbreviations and trailing closing quotes or brackets. Blank text returns `[]`.

`blameVersionChain` verifies that the supplied snapshots form a valid chain,
verifies every snapshot hash, reads them in canonical order through
`options.format ?? docxFormat`, and walks them from oldest to latest. An empty
snapshot list returns an empty result with `latestVersionId: null`.

### Blame result and attribution rules

`DocumentBlame` contains `versions`, `latestVersionId`, `paragraphs`,
`sentences`, and `refusals`. `BlamedVersion` contains `versionId`, `contentHash`,
and optional `restoredFromVersionId`.

`ParagraphBlame` and `SentenceBlame` contain `storyPartName`, `paragraphId`,
sentence index and offsets where applicable, `text`, `resolved`, `changeSource`,
`versionId`, `author`, `authorId`, `authorName`, `date`, optional `ooxmlId`,
`attribution`, optional `refusal`, and paragraph `sentences`. `authorId` is
`string | null`.

`AttributionRecord` contains `changeSource`, `versionId`, `author`, `authorId`,
`authorName`, `versionAuthorId`, `versionAuthorName`, `date`, `createdAt`,
`reason`, optional `ooxmlId`, optional `trackedAuthor`, optional `trackedDate`,
and optional `restoredFromVersionId`.

`changeSource` is one of:

- `initial_version` — content originating in the root version, attributed to
  that version's author metadata.
- `version_save` — untracked content first introduced by a later version,
  attributed to that version's author metadata.
- `tracked_change` — active tracked markup introduced since the baseline model,
  attributed to the recorded `trackedAuthor` and `trackedDate`, with `ooxmlId`
  when present. `authorId` is copied from version metadata only when
  `trackedAuthor === meta.authorName`; otherwise it is `null`. Missing tracked
  author or date is never replaced with version author metadata: it produces an
  `unresolvable_identity` refusal and an unresolved entry, throwing in
  `strict` mode. A tracked change is matched to a sentence only when its text
  overlaps that sentence; there is no fallback to an unrelated change.
- `restored_version` — a version whose explicit `meta.restoredFromVersionId` is
  present. The restored target version is used as the attribution baseline so
  unchanged copied content carries forward the target's prior attribution. New
  or changed content relative to the target reflects the restore version
  metadata and records `restoredFromVersionId`. Restore provenance is driven by
  `restoredFromVersionId`, not by matching content hashes.

Paragraph alignment uses unique `sourceParaId` first, then unique text, then
the same conservative, order-preserving similarity tier as comparison. A
similarity-paired paragraph whose text changed is attributed to the version
that changed it, and unchanged sentences carry forward their prior attribution
where sentence identity allows. Equally good similarity candidates are left
unmatched and produce `ambiguous_identity`; other ambiguous paragraph or
sentence matches produce `ambiguous_identity`, and changed paragraphs with no
resolvable identity produce `unresolvable_identity` when any of their sentences
appears in the previous version. A paragraph whose wording appears nowhere in
the previous version is attributed to the version that saved it, whether it is
new or replaces one that was removed. In non-strict mode entries
are marked `resolved: false` with a `refusal` and `attribution: null`; in
`strict` mode the first refusal throws a `TrackerRefusalError`. Undecidable
tracked changes with missing property snapshots produce
`missing_property_snapshot`.

Author identity attribution uses only explicit inputs: version metadata authors
and tracked-change author/date strings. There is no fuzzy author-name matching
or display-name heuristic, and host-supplied identity resolvers are not
implemented yet; mapping recorded author names to known identities remains a
host/future extension. The tracker never reassigns missing tracked-change
metadata to the version author.

### Following a paragraph through the history

Paragraph ids are not lasting: Word replaces them when text is moved, sorted or
pasted, and replaces all of them if one is missing. `traceParagraphs` works out
from the whole history which paragraph is which, and gives each paragraph of a
version:

- `identity`: the same in every version the paragraph is in. It is derived, not
  stored, and versions saved later do not change it. Treat it as opaque.
- `firstVersionId`, the version it first appears in, and `textVersionId`, the
  one that gave it its present wording.
- `mayBe`: identities of removed paragraphs it resembles but could not be
  matched to. It is then treated as new, and this says that is not certain.

`followParagraph` takes a paragraph of one version and finds it in another,
earlier or later (the latest by default). The answer is `present` with the
paragraph, `removed` with the version that removed it, `not_yet_added`, or
`uncertain` with the candidates. A paragraph that was removed and comes back,
by a restore or otherwise, is the same one if its id or its exact text shows it.

Matching follows the rules in section 6. Limits: a paragraph that is both moved
and heavily reworded in one version is `uncertain` or treated as new, and a
paragraph is not followed from one part of the document to another, such as from the body
to a footnote, or into a header that was given another part name.

## 8. Version Anchors and Evidence Links

### Version anchors

`VersionAnchor` is a strict serialisable reference containing `documentId`,
`versionId`, `contentHash`, and optional `locator` (`storyPartName`,
`paragraphId`, `sentenceIndex`, `startOffset`, `endOffset`). `createVersionAnchor(
documentId, meta, locator?)` builds and validates an anchor from version
metadata.

`verifyVersionAnchor(anchor, versions, options?)` is synchronous and
metadata-only:

```ts
verifyVersionAnchor(
  anchor: VersionAnchor,
  versions: readonly VersionMeta[],
  options?: { readonly documentId?: string },
): AnchorVerificationResult
```

It validates anchor structure, optional expected `documentId`, the supplied
chain via `verifyVersionChain`, version existence, metadata `documentId` when
present, and metadata `contentHash` equality. It returns `{ valid: true, meta }`
or `{ valid: false, refusal }` using `anchor_mismatch`, `version_not_found`, or
the first chain issue. It does not load bytes, hash content, or resolve
locators.

`verifyAnchorLocator(document, locator, versionId)` is a synchronous helper
over the neutral `TrackedDocument` that returns a `TrackerRefusal` or `null`.
`verifyOoxmlAnchorLocator` is its Word compatibility wrapper. It resolves
`storyPartName`, `paragraphId`, and `sentenceIndex` (using
`splitParagraphSentences` across the paragraph or matching story paragraphs),
and checks `startOffset`/`endOffset` against the anchored paragraph text, or
against story paragraph texts joined by newlines when no paragraph is named.
Failures return `unresolvable_identity` with locator context.

`tracker.verifyAnchor(anchor, options?)` is async and performs full
verification:

1. List versions for `anchor.documentId`, converting expected store failures
   into `{ valid: false, refusal }`.
2. Run `verifyVersionAnchor` metadata validation.
3. Load the anchored snapshot through `loadVerifiedVersion`, verifying chain
   metadata and SHA-256 bytes; tampering returns `integrity_mismatch`.
4. When a locator is present, read the verified bytes through the tracker's
   configured format (default `docxFormat`) and run `verifyAnchorLocator`;
   format reading failure returns `invalid_package` and locator failure returns
   `unresolvable_identity`.
5. Return `{ valid: true, meta }` only when all checks pass. Unexpected
   non-tracker errors propagate.

An anchor never silently retargets to a newer version, and hash drift is never
accepted as close enough.

### Evidence links

`createEvidenceLink(input)` validates and returns a `VersionEvidenceLink` with
`id`, `kind`, `anchor`, `createdAt`, and optional `summary`. Kinds are `verify`,
`redact`, `agent`, `comment`, and `audit`.

The host persists evidence payloads and links. The tracker supplies the
contract and verifies anchors; it does not run checks, store evidence, or
report whether evidence matches the latest version. Hosts verify anchors before
binding, displaying, or exporting evidence, and create a new anchor and link
when re-running a check on new content. Evidence attached to one version does
not automatically apply to later versions.

## 9. History Receipts

A history receipt is a portable, self-contained proof of a document's history
up to one version. A host can email it, attach it to a signed document, or
print it; later verification against the store detects whether earlier history
was rewritten.

`HistoryReceipt` is a strict object with `version: 1`, `documentId`,
`versionId`, 1-based `versionCount` (the position of `versionId` in the chain),
`contentHash`, `historyDigest`, and offset-aware ISO `issuedAt`.

### Digest algorithm

For the ordered, verified chain `entry_0 .. entry_n` from root to version:

- `digest_0 = sha256Hex(utf8("document-history-v1\n" + canonicalJson(entry_0)))`
- `digest_i = sha256Hex(utf8(digest_{i-1} + "\n" + canonicalJson(entry_i)))`

Each `entry` is:

```
{
  versionId,
  parentVersionId,
  contentHash,
  authorId,
  authorName,
  createdAt,
  reason,
  restoredFromVersionId, // omitted when absent
  lineage                // omitted when absent
}
```

`canonicalJson` serialises JSON with object keys sorted recursively and no
whitespace; `undefined` object values are omitted. `sha256Hex` produces a
lowercase hexadecimal SHA-256 digest. The running digest at a version covers
only the entries from the root through that version, so a receipt for an
earlier version remains valid after later versions are appended.

### Tracker API

- `tracker.getHistoryReceipt(documentId, versionId?)` returns a receipt for the
  named version or the latest version. It verifies the chain and the target
  snapshot's bytes against `contentHash` before issuing the receipt. Chain and
  integrity failures refuse with existing codes such as `invalid_lineage`,
  `version_not_found`, or `integrity_mismatch`.
- `tracker.verifyHistoryReceipt(receipt)` returns `{ valid: true }` or
  `{ valid: false, refusal }`. It validates the receipt shape
  (`invalid_receipt`), loads current version metadata (`document_not_found` or
  `version_not_found` when missing), and recomputes the digest at
  `receipt.versionId`. A mismatch in `versionCount`, `contentHash`, or
  `historyDigest` returns `history_rewritten` with the receipt version ID. It
  then re-hashes the stored bytes of every version from the root through
  `receipt.versionId`; bytes that no longer match their recorded hash return
  `integrity_mismatch` for that version. Expected failures are returned as refusals rather than thrown.

### What receipts do and do not prove

A valid receipt shows that the metadata chain from the root through the
receipt's version still matches the digest recorded when the receipt was
issued. Because each entry includes `contentHash`, a consistent rewrite of an
earlier version's bytes and recorded hash is detected as `history_rewritten`,
not just a bytes-versus-hash mismatch.

A receipt does not prove that a document's content is legally correct, that
authors are truthful, or that no versions were appended after the receipt's
version. Verification re-hashes every stored snapshot up to the receipt's
version, so a swapped file whose recorded hash was left unchanged is reported as
`integrity_mismatch`. Rewriting storage consistently does not change an already
issued receipt, so verifying that receipt detects the rewrite unless the
externally held receipt itself is replaced.

## 10. Milestones and Final Versions

A milestone is a named, append-only marker on a document version. The host
supplies a `MilestoneStore`; when none is configured, `addMilestone` and
`listMilestones` refuse with `milestones_unavailable`.

`MilestoneStore` has only `listMilestones(documentId)` and
`addMilestone(milestone)`; there is no update or delete. Milestones are listed
in insertion order. `createInMemoryMilestoneStore()` stores and returns
defensive copies.

`Milestone` is a strict object with `id`, `documentId`, `versionId`, trimmed
`label` of 1–120 characters, nullable `note` of at most 2000 characters,
`final`, `authorId`, `authorName`, `createdAt`, and an embedded `receipt`
captured for its version when the milestone is recorded.

### `addMilestone` rules

`addMilestone({ documentId, versionId?, label, note?, final?, authorId?,
authorName? })` defaults `versionId` to the latest version and records the
receipt at that version. Default author metadata uses `local-user` as
`authorId` and `Local user` as `authorName`; the tracker's `now` and
`nextMilestoneId` options supply timestamps and identifiers.

Each rule refuses with a typed code:

- empty or overlong label, or note over 2000 characters → `invalid_milestone`;
- label already used on the document, compared case-insensitively after
  trimming → `milestone_conflict`;
- `final: true` targeting any version other than the latest →
  `invalid_milestone`;
- a second final milestone, or any milestone after a final milestone exists →
  `document_final`;
- unknown version → `version_not_found`;
- no milestone store configured → `milestones_unavailable`.

### Final lock scope

Once a final milestone exists for a document, the tracker's `saveVersion` and
`restoreVersion` refuse with `document_final` before writing to the version
store. Reading history, loading verified versions, comparing, blaming, listing
milestones, and issuing or verifying receipts remain available.

The lock is enforced by the tracker, not by the storage layer. Writes that
bypass the tracker and go directly to storage are not prevented, but changes to
history up to a milestone's version are detected when the embedded receipt is
verified or when `listHistory` checks milestone receipts (`history_rewritten`).

## 11. Returned Drafts

`tracker.reviewReturnedDraft({ documentId, bytes, baseVersionId? })` reviews a
file sent back by someone else. It stores nothing. To keep the file, pass the
same bytes to `saveVersion` with `review.base.versionId` as the base; that
refuses with `stale_base_version` if newer versions exist. In that case, combine
the two with `combineDraft`, described below.

### How untracked changes are found

`DocumentFormat.readViews` reads a file twice: `original`, with every revision
mark rejected, and `current`, with every mark accepted. The review compares the
original view of the returned file with the original view of the version sent
out. A difference between those two has no revision mark to account for it.

Identical paragraphs are paired in order first, so repeated text and blank lines
are not reported. Run boundaries, bookmarks, spelling markers, comment markers,
blank headers and footers, and other save-time residue are ignored.

Page numbers that Word calculates change as a document is laid out, so both
views show the field's name in place of its value: `Page [PAGE] of [NUMPAGES]`.
This covers `PAGE`, `NUMPAGES`, `SECTIONPAGES`, and `PAGEREF`. A page number
typed over a field is still reported.

### Result

- `base` names the version the file came from. `match` is `exact` (same bytes),
  `chosen` (named by the caller), `likely`, or `uncertain`. `ambiguous` is true
  when another version fits equally well. Ask the user to confirm the version
  when `match` is `uncertain` or `ambiguous` is true.
- `trackedChanges` lists revision marks that were not in the version sent out.
- `settledChanges` lists marks in the version sent out that are now missing or
  altered, for example because the recipient accepted or rejected them.
- `untrackedChanges` and `untrackedMoves` list differences with no mark.
- `overlaps` lists paragraphs changed differently in the returned file and in
  versions saved since the base.
- `complete` is false when `unresolved` marks could not be applied. Do not
  present an empty `untrackedChanges` as a clean result in that case.

### Limits

The review covers paragraph text (including tables, notes, headers, and
footers), paragraph and character styles, and link targets. It does not detect
untracked changes to direct formatting such as bold, automatic numbering, style
definitions, images, or comments. Deleted table rows and merged cells are
visible only through the text they hold.

### Combining a draft with newer versions

`tracker.combineDraft({ documentId, bytes, baseVersionId?, currentVersionId?, choices? })`
brings what a returned draft changed into the latest version. It compares both
with the version the draft was made from. It stores nothing: save the returned
`bytes` with `saveVersion`, using `currentVersionId` as the base. History stays a
single line, and the combined document is simply its next version.

- `items` lists everything the draft changed that the latest version did not
  already have. Each has the wording before, in the latest version, in the draft,
  and with both changes where they fit together.
- `options` says what can be chosen for an item: `current` keeps the latest
  version, `draft` takes the draft, and `combined` has both changes.
- `choice` is `null` where both changed the same or neighbouring words, or one
  removed what the other changed. Someone has to decide those. Pass the answer in
  `choices`, keyed by the item's `id`.
- `undecided` counts them, and `bytes` is `null` until there are none.
- `bothChanged` marks items changed on both sides. Changes that fit together can
  still contradict each other, so show these to the user.

Pass `currentVersionId` back when saving choices. If a newer version has been
saved since, the call refuses with `stale_base_version` instead of applying them
to a document the user has not seen. A document marked final is refused with
`document_final`, and a format without `combine` with `unsupported_construct`.

New footnotes, comments, pictures, links, and list numbering come over with the
text that uses them. These do not:

- page setup and section breaks (`sectionsLeftOut` counts the breaks)
- changes to style definitions
- comments the draft deleted or resolved

A tracked move arrives as a tracked deletion and a tracked insertion, and is one
item, so a clause is never kept in both places. If one side moved a clause with
tracking and the other changed it, someone has to choose. `undoesMove` marks items
where taking the draft's wording puts a clause back where it was before the
current version moved it, and `losesComment` those where it would lose a comment
added in the current version, which are never settled without asking.

A clause one side split or joined and the other changed is also one side or the
other. If a table's columns were changed on both sides, the table is chosen as a whole. The combined
version is attributed to whoever saves it.

### Separate drafts

A separate draft is a document of its own, started from a version of another and
combined with it later. Neither document's history branches: each stays a single
line of versions.

- `tracker.startDraft({ documentId, versionId?, draftId, reason })` copies a
  version, the latest by default, into a new document with the id `draftId`.
- `tracker.draftOf(draftId)` says what a document is a draft of.
  `tracker.listDrafts(documentId)` lists its drafts, oldest first.
- `tracker.combineSeparateDraft({ draftId, draftVersionId?, currentVersionId?, choices? })`
  returns the same result as `combineDraft`, and stores nothing.
- `tracker.saveCombinedDraft` takes the same input with every field, saves the
  next version of the document, and records what was combined. It refuses with
  `undecided_changes` until every item has a choice, and with
  `stale_base_version` if either document has changed since.

A draft can be combined more than once. After the first time, only what changed in
the draft since the last time is new, so a change that was turned down is not
offered again. The draft itself is never changed, and does not pick up what
changed in the document.

A host supplies a `DraftStore` in the tracker's `drafts` option, with
`loadDraft`, `listDrafts`, and `saveDraft`. `createInMemoryDraftStore` is one.
Without it these operations refuse with `drafts_unavailable`. A draft can be
started from a final document, but not combined with one.

## 12. History Files

A history file (`.stet`) holds one document with its versions and milestones,
to be sent or stored as a unit. [history-file.md](history-file.md) specifies it
for other programs.

- `collectHistory({ store, milestones?, drafts? }, { documentId, title,
fileExtension })` gathers a `DocumentHistory` from a host's stores.
- `chooseVersions(history, versionIds)` returns a copy with only those versions
  and their milestones, for someone who should not have the rest. The first
  version after each gap gets `meta.leftOutBefore`, which says how many are
  missing and carries the digests that let the copy be checked against the whole
  history. The copy ends at the last version chosen and drops `draftOf`.
- `writeHistoryFile(history, { maxBytes? })` returns the file's bytes. The same
  history always gives the same bytes. A history that does not check out is
  refused.
- `protectHistoryFile(file, password)` encrypts a history file. The password has to
  have 10 characters or more. `createFilePassword()` makes a good one.
- `readHistoryFile(bytes, { maxBytes?, password? })` checks the whole file and returns the
  `DocumentHistory`, or throws a `TrackerRefusalError`. It does not open the
  versions themselves: a version that is not a readable document is refused by
  the tracker when it is used.
- `openHistoryStores(history, options?)` returns in-memory `store`,
  `milestones` and `drafts` holding that history, for `createHistoryTracker`.
  New versions get random ids, so that two people carrying on from the same
  file cannot give different versions the same id.
- `checkConfirmations({ documentId, versions, milestones? })` checks who confirmed
  each version, by its id, and each milestone. The state is `confirmed` with a `key`,
  `none`, or `unknown` if the method is not known. It throws `confirmation_mismatch`
  if one does not fit. Reading, writing and adding a history all check this too.
- `compareHistoryCopies(first, second)` says how a second copy of the same
  document's history stands to the first: `same`, `ahead`, `behind`, `diverged`,
  `unrelated`, or `unclear` where too much was left out to tell, with the last version they share and any milestones only the
  second has. Versions are shared only if everything recorded about them and all
  before them agrees. Either copy may have versions left out.

A tracker works on a history with versions left out. `blameVersion` does not
attribute text that is new after a gap: it is unresolved with `versions_left_out`,
unless a tracked change says who wrote it. For `traceParagraphs` and
`followParagraph`, the first version with a paragraph, and the one that removed
it, are the first of those included. A store that keeps such a history must keep
`leftOutBefore`.

History stays linear, so diverged copies are not joined into one chain. Call
`combineDraft` with the other copy's latest bytes and `commonVersionId` as the
base, and save the result as the next version.

`maxBytes` limits the unpacked contents and defaults to 512 MiB. A file holds
at most 10,000 versions. Both functions hold the whole history in memory.

## 13. Explicit Refusal and Error Semantics

`TrackerRefusal` contains a `TrackerRefusalCode`, non-empty `message`, and
optional `versionId`, `partName`, `paragraphId`, and `detail`. Messages identify
structural locations and hashes without including raw document content.

`TrackerRefusalError` extends `Error`, exposes `refusal`, `code`, and
`toRefusal()`, and can be constructed from a `TrackerRefusal` or a code with
optional message and context.

`TrackerRefusalCode` is the closed union:

- `document_not_found` — the document has no saved versions or cannot be loaded.
- `version_not_found` — the requested version does not exist.
- `stale_base_version` — a save's `baseVersionId` or a restore's
  `expectedBaseVersionId` does not match the latest version, or a newer version
  was saved while a draft was being combined.
- `invalid_lineage` — invalid chain structure, lineage mismatch, invalid restore
  provenance, or inconsistent store restore topology.
- `invalid_package` — snapshot bytes are not a valid `.docx`/OOXML package or
  text package parsing failed.
- `integrity_mismatch` — hash, loaded metadata, or restore content disagrees
  with recorded metadata.
- `unsupported_construct` — a recognised construct cannot be faithfully
  compared or attributed.
- `unresolvable_identity` — a tracked-change author or content element cannot be
  resolved to an attribution.
- `ambiguous_identity` — a content element matches multiple possible
  attributions.
- `missing_property_snapshot` — a tracked formatting revision lacks its prior
  property snapshot.
- `identical_content` — an identical-content restore was requested with refusal
  enabled.
- `anchor_mismatch` — anchor document, version, hash, or metadata disagrees with
  the verified history.
- `version_id_conflict` — a version ID is duplicated or reused.
- `history_rewritten` — history metadata up to a receipt's version no longer
  matches the recorded history digest, position, or content hash.
- `invalid_receipt` — a history receipt is malformed.
- `invalid_milestone` — a milestone label, note, author metadata, or final
  target is invalid.
- `milestone_conflict` — a milestone label is already used on the document.
- `document_final` — the document already has a final milestone, or a change
  was requested after one was recorded.
- `milestones_unavailable` — a milestone operation was called on a tracker
  without a `MilestoneStore`.
- `drafts_unavailable` — a separate-draft operation was called on a tracker
  without a `DraftStore`.
- `undecided_changes` — a combined draft was saved with items still undecided.
- `invalid_history_file` — a history file is damaged, incomplete, malformed or
  too large, or a history cannot be written as one.
- `newer_history_file` — a history file uses a later version of the format.
- `document_exists` — a history was added to a library that has the document.
- `newer_library` — a library was made by a later version of Stet.
- `library_locked` — an encrypted library was opened without a key.
- `wrong_recovery_code` — a recovery code is mistyped or of another library.
- `already_encrypted` — a library was to be encrypted twice.
- `not_encrypted` — a library was to be backed up before it was encrypted.
- `backup_unavailable` — a backup cannot be reached or written to.
- `confirmation_mismatch` — something changed after it was confirmed.
- `password_needed` — a history file is protected and no password was given.
- `wrong_password` — the password is wrong, or the protected file is damaged. The two
  cannot be told apart.
- `password_too_short` — a file was to be protected by a password that is too short.
- `versions_left_out` — text cannot be attributed, because it may come from a
  version that this copy of the history does not include.

Error normalisation:

- `toTrackerRefusalError(error, context?)` returns an existing
  `TrackerRefusalError`, maps `VersionStoreError` and compatible errors
  recognised by `isVersionStoreErrorLike` one-to-one, maps `DocumentFormatError`
  and `OoxmlError` codes to `invalid_package`, `unresolvable_identity`, or
  `unsupported_construct`, and rethrows any other error unchanged.
- `asTrackerRefusalError(error, context?)` performs the same conversion for
  expected error types and returns `null` for unexpected errors.
- `isTrackerRefusalError(error)` narrows to `TrackerRefusalError`.

Unexpected runtime or transport errors are not disguised as
`unsupported_construct`; they propagate to the caller. There is no partial
success path that omits unknown content, ignores a hash mismatch, discards a
stale write, or assigns an uncertain author.

## 14. Host Integration Boundary

Stet remains headless and stateless. The host owns:

- **History UI.** Version timelines, labels, comparison rendering, restore
  confirmation, conflict recovery, localization, and accessibility. The host
  consumes tracker output and never fabricates provenance.
- **Persistence.** Using a library ([library.md](library.md)), or implementing
  `DocumentLibrary` or `VersionStore` with transactional append-only
  writes, atomic optimistic concurrency, unique IDs, immutable blob storage,
  tenant isolation, retention, and migrations. The store records
  `restoredFromVersionId` on restores and enforces `expectedBaseVersionId`.
  Hosts can persist and transmit metadata using the
  `stet` schemas.
- **Identity and access.** Resolving the acting identity, enforcing
  permissions, recording audit logs, and supplying any future identity resolver
  for tracked-change author names. Mapping recorded author names to known
  identities is currently a host responsibility.
- **Evidence workflows.** Creating anchors before checks, persisting evidence
  links and payloads, re-verifying anchors, deciding when to re-run checks, and
  presenting historical evidence. The tracker verifies anchors but stores no
  evidence and runs no product feature.
- **Audit export.** Assembling verified chains, comparison and blame reports,
  anchors, evidence links, and retention metadata as the product requires.

Current extensions intentionally left to hosts or future work:

- full package-part XML diffing for non-story parts (currently reported only as
  changed section names);
- deep cell-level table diffs (currently table XML, row counts, and cell
  counts);
- host identity resolvers for tracked-change author strings.

Stet never performs network I/O, reads credentials, writes database
rows, renders UI, or resolves product authorization. Hosts integrate through
`VersionStore`, `VersionAnchor`, `VersionEvidenceLink`, and the public
`stet` APIs.
