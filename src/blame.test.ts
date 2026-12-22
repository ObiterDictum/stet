import { describe, expect, it } from 'bun:test'

import {
  applyDocumentEdits,
  createSyntheticDocx,
  parseDocx,
  serialiseDocx,
  type OoxmlDocument,
} from '@scribo/ooxml'

import { splitParagraphSentences, blameVersionChain } from './blame'
import { sha256Hex } from './chain'
import { TrackerRefusalError } from './errors'
import { createHistoryTracker } from './tracker'
import {
  createInMemoryVersionStore,
  type VersionSnapshot,
  type VersionMeta,
} from './storage'
import { docxFormat } from './formats/docx/format'

const INITIAL_TIME = '2026-01-01T10:00:00.000Z'
const COLLEAGUE_TIME = '2026-01-02T10:00:00.000Z'
const COUNSEL_TIME = '2026-01-03T10:00:00.000Z'
const RESTORE_TIME = '2026-01-04T10:00:00.000Z'
const TRACKED_DATE = '2026-02-20T09:30:00.000Z'

function sequentialNow(times: readonly string[]) {
  let index = 0
  return () => times[Math.min(index++, times.length - 1)] ?? INITIAL_TIME
}

function paragraphsOf(document: OoxmlDocument) {
  return (
    document.model.stories.find((story) => story.kind === 'document')
      ?.paragraphs ?? []
  )
}

function paragraphBySourceId(document: OoxmlDocument, sourceParaId: string) {
  const paragraph = paragraphsOf(document).find(
    (candidate) => candidate.sourceParaId === sourceParaId,
  )
  if (!paragraph) throw new Error(`Paragraph ${sourceParaId} is missing.`)
  return paragraph
}

async function expectRefusal(
  promise: Promise<unknown>,
  code: TrackerRefusalError['code'],
  versionId?: string,
): Promise<TrackerRefusalError> {
  try {
    await promise
  } catch (error) {
    expect(error).toBeInstanceOf(TrackerRefusalError)
    const refusal = error as TrackerRefusalError
    expect(refusal.code).toBe(code)
    if (versionId !== undefined) {
      expect(refusal.refusal.versionId).toBe(versionId)
    }
    return refusal
  }
  throw new Error(`Expected TrackerRefusalError(${code}).`)
}

async function buildThreeVersionChain() {
  const adapter = createInMemoryVersionStore({
    now: sequentialNow([
      INITIAL_TIME,
      COLLEAGUE_TIME,
      COUNSEL_TIME,
      RESTORE_TIME,
    ]),
  })
  const tracker = createHistoryTracker(adapter, { format: docxFormat })
  const documentId = 'doc-blame'
  const bytes1 = await createSyntheticDocx([
    { text: 'First sentence. Second sentence.', paraId: 'AAAAAAAA' },
    { text: 'Unchanged paragraph.', paraId: 'BBBBBBBB' },
  ])
  const v1 = await tracker.saveVersion({
    documentId,
    baseVersionId: null,
    bytes: bytes1,
    reason: 'Initial version',
    authorId: 'user-a',
    authorName: 'A. Smith',
  })

  const v2Document = await parseDocx(bytes1)
  const colleagueParagraph = paragraphBySourceId(v2Document, 'BBBBBBBB')
  const colleagueRun = colleagueParagraph.runs[0]
  if (!colleagueRun) throw new Error('Colleague run is missing.')
  applyDocumentEdits(v2Document, [
    {
      type: 'replace_run_text',
      runId: colleagueRun.id,
      text: 'Unchanged paragraph edited.',
    },
  ])
  const bytes2 = await serialiseDocx(v2Document)
  const v2 = await tracker.saveVersion({
    documentId,
    baseVersionId: v1.versionId,
    bytes: bytes2,
    reason: 'Save by colleague',
    authorId: 'user-b',
    authorName: 'B. Jones',
  })

  const v3Document = await parseDocx(bytes2)
  const counselParagraph = paragraphBySourceId(v3Document, 'AAAAAAAA')
  const counselRun = counselParagraph.runs[0]
  if (!counselRun) throw new Error('Counsel run is missing.')
  applyDocumentEdits(
    v3Document,
    [
      {
        type: 'replace_run_text',
        runId: counselRun.id,
        text: 'First sentence. Third sentence.',
      },
    ],
    { author: 'C. Counsel', date: TRACKED_DATE },
  )
  const bytes3 = await serialiseDocx(v3Document)
  const v3 = await tracker.saveVersion({
    documentId,
    baseVersionId: v2.versionId,
    bytes: bytes3,
    reason: 'Tracked-change edit by counsel',
    authorId: 'user-c',
    authorName: 'C. VersionAuthor',
  })

  return { adapter, tracker, documentId, v1, v2, v3 }
}

describe('splitParagraphSentences', () => {
  it('splits standard sentences and keeps offsets aligned', () => {
    const text =
      'First sentence. Second sentence! Third question? (Fourth quoted.)'
    const spans = splitParagraphSentences(text)
    expect(spans.map((span) => span.text)).toEqual([
      'First sentence.',
      'Second sentence!',
      'Third question?',
      '(Fourth quoted.)',
    ])
    expect(spans.map((span) => span.index)).toEqual([0, 1, 2, 3])
    for (const span of spans) {
      expect(text.slice(span.startOffset, span.endOffset)).toBe(span.text)
    }
    expect(splitParagraphSentences('   \n\t ')).toEqual([])
  })

  it('does not split after legal abbreviations', () => {
    const abbreviations = [
      'Mr.',
      'Mrs.',
      'Ms.',
      'Dr.',
      'Co.',
      'Ltd.',
      'Inc.',
      'No.',
      'cl.',
      's.',
      'para.',
      'v.',
      'e.g.',
      'i.e.',
    ]
    for (const abbreviation of abbreviations) {
      const text = `Alpha ${abbreviation} Beta. Gamma.`
      expect(
        splitParagraphSentences(text).map((span) => span.text),
        abbreviation,
      ).toEqual([`Alpha ${abbreviation} Beta.`, 'Gamma.'])
    }

    const legal = splitParagraphSentences(
      'Mr. Smith met Mrs. Jones at Acme Co. Ltd. and No. 5 cl. 4 s. 2 para. 3. See Smith v. Jones (e.g. at para. 4; i.e. test). Next sentence.',
    )
    expect(legal.map((span) => span.text)).toEqual([
      'Mr. Smith met Mrs. Jones at Acme Co. Ltd. and No. 5 cl. 4 s. 2 para. 3.',
      'See Smith v. Jones (e.g. at para. 4; i.e. test).',
      'Next sentence.',
    ])
  })
})

describe('blameVersionChain', () => {
  it('attributes paragraphs and sentences across a three-version linear chain', async () => {
    const { tracker, documentId, v1, v2, v3 } = await buildThreeVersionChain()
    const blame = await tracker.blameVersion(documentId, v3.versionId)

    expect(blame.latestVersionId).toBe(v3.versionId)
    expect(blame.versions.map((version) => version.versionId)).toEqual([
      v1.versionId,
      v2.versionId,
      v3.versionId,
    ])

    const counselParagraph = blame.paragraphs.find(
      (paragraph) => paragraph.sourceParaId === 'AAAAAAAA',
    )
    expect(counselParagraph).toBeDefined()
    expect(counselParagraph).toMatchObject({
      resolved: true,
      changeSource: 'tracked_change',
      author: 'C. Counsel',
      authorId: null,
      authorName: 'C. Counsel',
      date: TRACKED_DATE,
      versionId: v3.versionId,
    })
    expect(counselParagraph?.ooxmlId).toBeDefined()
    expect(counselParagraph?.refusal).toBeUndefined()
    expect(counselParagraph?.attribution).toMatchObject({
      changeSource: 'tracked_change',
      versionId: v3.versionId,
      author: 'C. Counsel',
      authorId: null,
      trackedAuthor: 'C. Counsel',
      trackedDate: TRACKED_DATE,
      ooxmlId: counselParagraph?.ooxmlId,
    })

    const counselSentences = counselParagraph?.sentences ?? []
    expect(counselSentences).toHaveLength(2)
    expect(counselSentences[0]).toMatchObject({
      sentenceIndex: 0,
      text: 'First sentence.',
      resolved: true,
      changeSource: 'initial_version',
      author: 'A. Smith',
      versionId: v1.versionId,
      date: INITIAL_TIME,
    })
    expect(counselSentences[1]).toMatchObject({
      sentenceIndex: 1,
      text: 'sentence.',
      resolved: true,
      changeSource: 'version_save',
      author: 'C. VersionAuthor',
      authorId: 'user-c',
      date: COUNSEL_TIME,
      versionId: v3.versionId,
    })
    expect(counselSentences[1]?.ooxmlId).toBeUndefined()

    const colleagueParagraph = blame.paragraphs.find(
      (paragraph) => paragraph.sourceParaId === 'BBBBBBBB',
    )
    expect(colleagueParagraph).toMatchObject({
      resolved: true,
      changeSource: 'version_save',
      author: 'B. Jones',
      versionId: v2.versionId,
      date: COLLEAGUE_TIME,
      text: 'Unchanged paragraph edited.',
    })
    expect(colleagueParagraph?.sentences[0]).toMatchObject({
      text: 'Unchanged paragraph edited.',
      changeSource: 'version_save',
      author: 'B. Jones',
      date: COLLEAGUE_TIME,
    })

    const defaultBlame = await tracker.blameVersion(documentId)
    expect(defaultBlame.latestVersionId).toBe(v3.versionId)
  })

  it('marks a restored version as restored_version with its restore provenance', async () => {
    const { tracker, documentId, v1, v3 } = await buildThreeVersionChain()
    const restored = await tracker.restoreVersion({
      documentId,
      targetVersionId: v1.versionId,
      reason: 'Restore initial version',
      authorId: 'user-d',
      authorName: 'D. Restorer',
      expectedBaseVersionId: v3.versionId,
    })

    const blame = await tracker.blameVersion(
      documentId,
      restored.meta.versionId,
    )
    expect(
      blame.versions.find(
        (version) => version.versionId === restored.meta.versionId,
      ),
    ).toMatchObject({
      restoredFromVersionId: v1.versionId,
      contentHash: v1.contentHash,
    })

    expect(restored.meta.authorName).toBe('D. Restorer')
    for (const paragraph of blame.paragraphs) {
      expect(paragraph.changeSource).toBe('initial_version')
      expect(paragraph.author).toBe('A. Smith')
      expect(paragraph.versionId).toBe(v1.versionId)
      expect(paragraph.date).toBe(INITIAL_TIME)
      expect(paragraph.attribution).toMatchObject({
        changeSource: 'initial_version',
        author: 'A. Smith',
        versionId: v1.versionId,
      })
    }
    const colleagueSentence = blame.paragraphs.find(
      (paragraph) => paragraph.sourceParaId === 'BBBBBBBB',
    )?.sentences[0]
    expect(colleagueSentence).toMatchObject({
      changeSource: 'initial_version',
      author: 'A. Smith',
      versionId: v1.versionId,
    })
    expect(
      blame.sentences.some((sentence) => sentence.author === 'D. Restorer'),
    ).toBe(false)
  })

  it('marks tracked changes with missing author or date as unresolvable', async () => {
    const makeTrackedChangeBytes = async (
      attributes: string,
    ): Promise<Uint8Array> => {
      const base = await parseDocx(await createSyntheticDocx(['Base.']))
      const part = base.sourceParts.get('word/document.xml')
      if (!part?.overlay) throw new Error('Document part is missing.')
      part.overlay.source =
        '<?xml version="1.0"?>' +
        '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">' +
        `<w:body><w:p><w:ins ${attributes}><w:r><w:t>Inserted.</w:t></w:r></w:ins></w:p></w:body></w:document>`
      part.dirty = true
      return serialiseDocx(base)
    }

    for (const attributes of [
      'w:id="1" w:date="2026-01-15T10:00:00Z"',
      'w:id="1" w:author="A. Smith"',
    ]) {
      const bytes = await makeTrackedChangeBytes(attributes)
      const meta: VersionMeta = {
        versionId: 'ver_1',
        parentVersionId: null,
        contentHash: await sha256Hex(bytes),
        authorId: 'user-a',
        authorName: 'A. Smith',
        createdAt: INITIAL_TIME,
        reason: null,
      }
      const blame = await blameVersionChain([{ meta, bytes }], {
        format: docxFormat,
      })
      expect(blame.paragraphs[0]).toMatchObject({
        resolved: false,
        changeSource: null,
        refusal: { code: 'unresolvable_identity' },
      })
      expect(
        blame.refusals.some(
          (refusal) => refusal.code === 'unresolvable_identity',
        ),
      ).toBe(true)
      await expectRefusal(
        blameVersionChain([{ meta, bytes }], {
          strict: true,
          format: docxFormat,
        }),
        'unresolvable_identity',
        'ver_1',
      )
    }
  })

  it('copies the version authorId only when tracked and version author names match', async () => {
    const adapter = createInMemoryVersionStore({
      now: sequentialNow([INITIAL_TIME, COLLEAGUE_TIME]),
    })
    const tracker = createHistoryTracker(adapter, { format: docxFormat })
    const documentId = 'doc-matching-author'
    const bytes1 = await createSyntheticDocx([
      { text: 'Clause one.', paraId: 'AAAAAAAA' },
    ])
    const v1 = await tracker.saveVersion({
      documentId,
      baseVersionId: null,
      bytes: bytes1,
      reason: 'Initial',
      authorId: 'user-a',
      authorName: 'A. Smith',
    })
    const next = await parseDocx(bytes1)
    const run = paragraphsOf(next)[0]?.runs[0]
    if (!run) throw new Error('Run is missing.')
    applyDocumentEdits(
      next,
      [{ type: 'replace_run_text', runId: run.id, text: 'Clause two.' }],
      { author: 'A. Smith', date: TRACKED_DATE },
    )
    const bytes2 = await serialiseDocx(next)
    const v2 = await tracker.saveVersion({
      documentId,
      baseVersionId: v1.versionId,
      bytes: bytes2,
      reason: 'Tracked edit',
      authorId: 'user-a',
      authorName: 'A. Smith',
    })
    const blame = await tracker.blameVersion(documentId, v2.versionId)
    const paragraph = blame.paragraphs[0]
    expect(paragraph).toMatchObject({
      changeSource: 'tracked_change',
      author: 'A. Smith',
      authorId: 'user-a',
    })
  })

  it('marks ambiguous paragraph identities in reports and refuses in strict mode', async () => {
    const adapter = createInMemoryVersionStore({
      now: sequentialNow([INITIAL_TIME, COLLEAGUE_TIME]),
    })
    const tracker = createHistoryTracker(adapter, { format: docxFormat })
    const documentId = 'doc-ambiguous'
    const bytes1 = await createSyntheticDocx(['Same.', 'Same.'])
    const v1 = await tracker.saveVersion({
      documentId,
      baseVersionId: null,
      bytes: bytes1,
      reason: 'v1',
    })
    const bytes2 = await createSyntheticDocx(['Same.', 'Same.', 'Added.'])
    const v2 = await tracker.saveVersion({
      documentId,
      baseVersionId: v1.versionId,
      bytes: bytes2,
      reason: 'v2',
    })

    const blame = await tracker.blameVersion(documentId, v2.versionId)
    expect(blame.paragraphs).toHaveLength(3)
    expect(
      blame.paragraphs.map((paragraph) => paragraph.refusal?.code),
    ).toEqual(['ambiguous_identity', 'ambiguous_identity', undefined])
    expect(blame.paragraphs.map((paragraph) => paragraph.changeSource)).toEqual(
      [null, null, 'version_save'],
    )
    expect(
      blame.refusals.some((refusal) => refusal.code === 'ambiguous_identity'),
    ).toBe(true)

    const refusal = await expectRefusal(
      tracker.blameVersion(documentId, v2.versionId, { strict: true }),
      'ambiguous_identity',
    )
    expect(refusal.refusal.versionId).toBe(v1.versionId)
  })

  it('gives new wording to the version that saved it, whatever it replaced', async () => {
    const adapter = createInMemoryVersionStore({
      now: sequentialNow([INITIAL_TIME, COLLEAGUE_TIME]),
    })
    const tracker = createHistoryTracker(adapter, { format: docxFormat })
    const documentId = 'doc-new-wording'
    const v1 = await tracker.saveVersion({
      documentId,
      baseVersionId: null,
      bytes: await createSyntheticDocx(['Alpha.', 'Beta.']),
      reason: 'v1',
    })
    const v2 = await tracker.saveVersion({
      documentId,
      baseVersionId: v1.versionId,
      bytes: await createSyntheticDocx([
        'Completely rewritten first paragraph text.',
        'Another wholly unrelated second paragraph.',
      ]),
      reason: 'v2',
      authorId: 'user-b',
      authorName: 'B. Jones',
    })

    const blame = await tracker.blameVersion(documentId, v2.versionId, {
      strict: true,
    })
    expect(
      blame.paragraphs.map((paragraph) => [
        paragraph.versionId,
        paragraph.authorName,
      ]),
    ).toEqual([
      [v2.versionId, 'B. Jones'],
      [v2.versionId, 'B. Jones'],
    ])
  })

  it('refuses a paragraph with no identity that holds earlier wording', async () => {
    const adapter = createInMemoryVersionStore({
      now: sequentialNow([INITIAL_TIME, COLLEAGUE_TIME]),
    })
    const tracker = createHistoryTracker(adapter, { format: docxFormat })
    const documentId = 'doc-unresolvable'
    const v1 = await tracker.saveVersion({
      documentId,
      baseVersionId: null,
      bytes: await createSyntheticDocx([
        'Kept sentence. One two three four five six seven eight nine ten.',
        'Beta.',
      ]),
      reason: 'v1',
    })
    const v2 = await tracker.saveVersion({
      documentId,
      baseVersionId: v1.versionId,
      bytes: await createSyntheticDocx([
        'Kept sentence. Red orange yellow green blue indigo violet black white.',
        'Another wholly unrelated second paragraph.',
      ]),
      reason: 'v2',
    })

    const blame = await tracker.blameVersion(documentId, v2.versionId)
    expect(
      blame.paragraphs.map((paragraph) => paragraph.refusal?.code),
    ).toEqual(['unresolvable_identity', undefined])
    await expectRefusal(
      tracker.blameVersion(documentId, v2.versionId, { strict: true }),
      'unresolvable_identity',
      v2.versionId,
    )
  })

  it('attributes similarity-matched edits to the editing version and carries unchanged sentences forward', async () => {
    const adapter = createInMemoryVersionStore({
      now: sequentialNow([INITIAL_TIME, COLLEAGUE_TIME]),
    })
    const tracker = createHistoryTracker(adapter, { format: docxFormat })
    const documentId = 'doc-similarity'
    const bytes1 = await createSyntheticDocx([
      'First sentence. Second sentence.',
      'Unchanged paragraph.',
    ])
    const v1 = await tracker.saveVersion({
      documentId,
      baseVersionId: null,
      bytes: bytes1,
      reason: 'v1',
      authorId: 'user-a',
      authorName: 'A. Smith',
    })
    const next = await parseDocx(bytes1)
    const run = paragraphsOf(next)[0]?.runs[0]
    if (!run) throw new Error('Source run is missing.')
    applyDocumentEdits(next, [
      {
        type: 'replace_run_text',
        runId: run.id,
        text: 'First sentence. Third sentence.',
      },
    ])
    const v2 = await tracker.saveVersion({
      documentId,
      baseVersionId: v1.versionId,
      bytes: await serialiseDocx(next),
      reason: 'v2',
      authorId: 'user-b',
      authorName: 'B. Jones',
    })

    const blame = await tracker.blameVersion(documentId, v2.versionId)
    expect(blame.refusals).toEqual([])
    expect(blame.paragraphs).toHaveLength(2)

    const edited = blame.paragraphs[0]
    expect(edited).toMatchObject({
      resolved: true,
      changeSource: 'version_save',
      versionId: v2.versionId,
      author: 'B. Jones',
      authorId: 'user-b',
      date: COLLEAGUE_TIME,
      text: 'First sentence. Third sentence.',
    })
    expect(edited?.refusal).toBeUndefined()
    expect(edited?.sentences).toHaveLength(2)
    expect(edited?.sentences[0]).toMatchObject({
      text: 'First sentence.',
      resolved: true,
      changeSource: 'initial_version',
      versionId: v1.versionId,
      author: 'A. Smith',
      date: INITIAL_TIME,
    })
    expect(edited?.sentences[1]).toMatchObject({
      text: 'Third sentence.',
      resolved: true,
      changeSource: 'version_save',
      versionId: v2.versionId,
      author: 'B. Jones',
      date: COLLEAGUE_TIME,
    })

    const unchanged = blame.paragraphs[1]
    expect(unchanged).toMatchObject({
      resolved: true,
      changeSource: 'initial_version',
      versionId: v1.versionId,
      author: 'A. Smith',
      date: INITIAL_TIME,
      text: 'Unchanged paragraph.',
    })
    expect(unchanged?.refusal).toBeUndefined()
  })

  it('keeps equally similar candidate paragraphs ambiguous and refuses in strict mode', async () => {
    const adapter = createInMemoryVersionStore({
      now: sequentialNow([INITIAL_TIME, COLLEAGUE_TIME]),
    })
    const tracker = createHistoryTracker(adapter, { format: docxFormat })
    const documentId = 'doc-similarity-ambiguous'
    const v1 = await tracker.saveVersion({
      documentId,
      baseVersionId: null,
      bytes: await createSyntheticDocx(['Alpha beta.', 'Alpha gamma.']),
      reason: 'v1',
    })
    const v2 = await tracker.saveVersion({
      documentId,
      baseVersionId: v1.versionId,
      bytes: await createSyntheticDocx(['Alpha beta gamma.']),
      reason: 'v2',
    })

    const blame = await tracker.blameVersion(documentId, v2.versionId)
    expect(blame.paragraphs).toHaveLength(1)
    expect(blame.paragraphs[0]).toMatchObject({
      resolved: false,
      changeSource: null,
      refusal: { code: 'ambiguous_identity' },
    })
    expect(
      blame.refusals.some((refusal) => refusal.code === 'ambiguous_identity'),
    ).toBe(true)
    await expectRefusal(
      tracker.blameVersion(documentId, v2.versionId, { strict: true }),
      'ambiguous_identity',
    )
  })

  it('rejects corrupted snapshot bytes with integrity_mismatch', async () => {
    const bytes = await createSyntheticDocx(['Alpha.'])
    const meta: VersionMeta = {
      versionId: 'ver_1',
      parentVersionId: null,
      contentHash: await sha256Hex(bytes),
      authorId: 'user-1',
      authorName: 'A. Smith',
      createdAt: INITIAL_TIME,
      reason: null,
    }
    const tampered = new Uint8Array(bytes)
    tampered[0] = (tampered[0] ?? 0) ^ 0xff
    const snapshot: VersionSnapshot = { meta, bytes: tampered }
    await expectRefusal(
      blameVersionChain([snapshot], { format: docxFormat }),
      'integrity_mismatch',
      'ver_1',
    )

    const adapter = createInMemoryVersionStore({
      now: () => INITIAL_TIME,
    })
    const tracker = createHistoryTracker(adapter, { format: docxFormat })
    const saved = await tracker.saveVersion({
      documentId: 'doc-corrupt',
      baseVersionId: null,
      bytes,
      reason: 'v1',
    })
    const tamperingAdapter = {
      loadVersion: async (documentId: string, versionId?: string) => {
        const snapshot = await adapter.loadVersion(documentId, versionId)
        const copy = new Uint8Array(snapshot.bytes)
        copy[0] = (copy[0] ?? 0) ^ 0xff
        return { meta: snapshot.meta, bytes: copy }
      },
      saveVersion: (input: Parameters<typeof adapter.saveVersion>[0]) =>
        adapter.saveVersion(input),
      listVersions: (documentId: string) => adapter.listVersions(documentId),
      restoreVersion: (input: Parameters<typeof adapter.restoreVersion>[0]) =>
        adapter.restoreVersion(input),
    }
    const corruptedTracker = createHistoryTracker(tamperingAdapter, {
      format: docxFormat,
    })
    await expectRefusal(
      corruptedTracker.blameVersion('doc-corrupt', saved.versionId),
      'integrity_mismatch',
      saved.versionId,
    )
  })
})
