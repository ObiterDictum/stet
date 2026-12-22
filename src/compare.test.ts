import { describe, expect, it } from 'bun:test'

import {
  applyDocumentEdits,
  canonicaliseParagraphIdentities,
  createSyntheticDocx,
  parseDocx,
  serialiseDocx,
  type OoxmlDocument,
} from '@scribo/ooxml'

import { verifySnapshotIntegrity, sha256Hex } from './chain'
import { compareVersionSnapshots } from './compare'
import { TrackerRefusalError } from './errors'
import { compareOoxmlDocuments } from './formats/docx'
import { type VersionSnapshot } from './storage'
import { docxFormat } from './formats/docx/format'

const FIXED_DATE = '2026-01-15T10:00:00.000Z'
const AUTHOR = 'A. Smith'
const encoder = new TextEncoder()

function mainStory(document: OoxmlDocument) {
  return document.model.stories.find((story) => story.kind === 'document')
}

function paragraphsOf(document: OoxmlDocument) {
  return mainStory(document)?.paragraphs ?? []
}

function captureRefusal(
  operation: () => unknown,
  code: TrackerRefusalError['code'],
): TrackerRefusalError {
  try {
    operation()
  } catch (error) {
    expect(error).toBeInstanceOf(TrackerRefusalError)
    const refusal = error as TrackerRefusalError
    expect(refusal.code).toBe(code)
    return refusal
  }
  throw new Error(`Expected TrackerRefusalError(${code}).`)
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

async function makeSnapshot(
  versionId: string,
  bytes: Uint8Array,
): Promise<VersionSnapshot> {
  return {
    meta: {
      versionId,
      parentVersionId: null,
      contentHash: await sha256Hex(bytes),
      authorId: 'user-1',
      authorName: AUTHOR,
      createdAt: FIXED_DATE,
      reason: null,
    },
    bytes,
  }
}

async function docxWithUndecidableTrackedChange(): Promise<OoxmlDocument> {
  const base = await parseDocx(await createSyntheticDocx(['Keep']))
  const part = base.sourceParts.get('word/document.xml')
  if (!part?.overlay) throw new Error('Document part is missing.')
  part.overlay.source =
    '<?xml version="1.0"?>' +
    '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">' +
    '<w:body><w:p><w:pPr>' +
    '<w:pPrChange w:id="6" w:author="A. Smith" w:date="2026-01-15T10:00:00Z">' +
    '<w:unknown/></w:pPrChange>' +
    '</w:pPr><w:r><w:t>Keep</w:t></w:r></w:p></w:body></w:document>'
  part.dirty = true
  return parseDocx(await serialiseDocx(base))
}

describe('compareOoxmlDocuments', () => {
  it('reports byte-equal documents as equal with every paragraph unchanged', async () => {
    const bytes = await createSyntheticDocx([
      { text: 'First paragraph.', paraId: 'AAAAAAAA' },
      { text: 'Second paragraph.', paraId: 'BBBBBBBB' },
    ])
    const from = await parseDocx(bytes)
    const to = await parseDocx(bytes)
    const comparison = compareOoxmlDocuments(from, to)

    expect(comparison.equal).toBe(true)
    expect(comparison.summary).toEqual({
      totalParagraphs: 2,
      unchanged: 2,
      added: 0,
      removed: 0,
      modified: 0,
      reformatted: 0,
      moved: 0,
      renumbered: 0,
      tables: {
        total: 0,
        unchanged: 0,
        added: 0,
        removed: 0,
        modified: 0,
      },
      trackedChanges: 0,
      refusals: 0,
    })
    expect(
      comparison.paragraphs.every((item) => item.kind === 'unchanged'),
    ).toBe(true)
    expect(comparison.refusals).toEqual([])

    const snapshot = await makeSnapshot('ver_1', bytes)
    const snapshotComparison = await compareVersionSnapshots(
      snapshot,
      snapshot,
      { format: docxFormat },
    )
    expect(snapshotComparison.equal).toBe(true)
    expect(
      snapshotComparison.paragraphs.every((item) => item.kind === 'unchanged'),
    ).toBe(true)
  })

  it('reports inserted, removed, and modified paragraphs with word deltas', async () => {
    const bytes = await createSyntheticDocx([
      { text: 'Alpha beta gamma.', paraId: '0AAAAAAA' },
      { text: 'Delete me.', paraId: '0BBBBBBB' },
      { text: 'Stable.', paraId: '0CCCCCCC' },
    ])
    const from = await parseDocx(bytes)
    const next = await parseDocx(bytes)
    const paragraphs = paragraphsOf(next)
    const first = paragraphs[0]
    const second = paragraphs[1]
    if (!first || !second) throw new Error('Source paragraphs are missing.')

    applyDocumentEdits(next, [
      {
        type: 'replace_run_text',
        runId: first.runs[0]?.id ?? '',
        text: 'Alpha beta delta.',
      },
      {
        type: 'insert_paragraph_after',
        paragraphId: first.id,
        text: 'Inserted paragraph.',
      },
      { type: 'delete_paragraph', paragraphId: second.id },
    ])
    canonicaliseParagraphIdentities(next)
    const to = await parseDocx(await serialiseDocx(next))
    const comparison = compareOoxmlDocuments(from, to)

    const modified = comparison.paragraphs.find(
      (item) => item.kind === 'modified',
    )
    expect(modified).toMatchObject({
      sourceParaId: '0AAAAAAA',
      alignment: 'source_para_id',
      fromText: 'Alpha beta gamma.',
      toText: 'Alpha beta delta.',
      formatChanged: false,
    })
    expect(modified?.deltas).toEqual([
      { kind: 'unchanged', text: 'Alpha beta ' },
      { kind: 'removed', text: 'gamma' },
      { kind: 'added', text: 'delta' },
      { kind: 'unchanged', text: '.' },
    ])

    const added = comparison.paragraphs.find((item) => item.kind === 'added')
    expect(added).toMatchObject({
      text: 'Inserted paragraph.',
      fromParagraphId: null,
      alignment: 'none',
      formatChanged: false,
    })
    expect(added?.deltas).toEqual([
      { kind: 'added', text: 'Inserted paragraph.' },
    ])

    const removed = comparison.paragraphs.find(
      (item) => item.kind === 'removed',
    )
    expect(removed).toMatchObject({
      sourceParaId: '0BBBBBBB',
      text: 'Delete me.',
      toParagraphId: null,
      alignment: 'none',
    })
    expect(removed?.deltas).toEqual([{ kind: 'removed', text: 'Delete me.' }])

    expect(
      comparison.paragraphs.find((item) => item.kind === 'unchanged'),
    ).toMatchObject({ sourceParaId: '0CCCCCCC', text: 'Stable.' })
    expect(comparison.summary).toMatchObject({
      totalParagraphs: 4,
      unchanged: 1,
      added: 1,
      removed: 1,
      modified: 1,
      reformatted: 0,
    })
    expect(comparison.equal).toBe(false)
  })

  it('reports a formatting change as reformatted', async () => {
    const bytes = await createSyntheticDocx([
      { text: 'Alpha beta.', paraId: 'AAAAAAAA' },
    ])
    const from = await parseDocx(bytes)
    const next = await parseDocx(bytes)
    const run = paragraphsOf(next)[0]?.runs[0]
    if (!run) throw new Error('Source run is missing.')

    applyDocumentEdits(next, [
      { type: 'set_run_emphasis', runId: run.id, bold: true },
    ])
    const to = await parseDocx(await serialiseDocx(next))
    const comparison = compareOoxmlDocuments(from, to)

    expect(comparison.paragraphs).toHaveLength(1)
    expect(comparison.paragraphs[0]).toMatchObject({
      kind: 'reformatted',
      formatChanged: true,
      fromText: 'Alpha beta.',
      toText: 'Alpha beta.',
    })
    expect(comparison.summary).toMatchObject({
      reformatted: 1,
      modified: 0,
      added: 0,
      removed: 0,
    })
    expect(comparison.equal).toBe(false)
  })

  it('reports a formatting change alongside text as modified with formatChanged', async () => {
    const bytes = await createSyntheticDocx([
      { text: 'Alpha beta.', paraId: 'AAAAAAAA' },
    ])
    const from = await parseDocx(bytes)
    const next = await parseDocx(bytes)
    const run = paragraphsOf(next)[0]?.runs[0]
    if (!run) throw new Error('Source run is missing.')

    applyDocumentEdits(next, [
      { type: 'replace_run_text', runId: run.id, text: 'Alpha delta.' },
      { type: 'set_run_emphasis', runId: run.id, bold: true },
    ])
    const to = await parseDocx(await serialiseDocx(next))
    const comparison = compareOoxmlDocuments(from, to)

    expect(comparison.paragraphs[0]).toMatchObject({
      kind: 'modified',
      formatChanged: true,
      fromText: 'Alpha beta.',
      toText: 'Alpha delta.',
    })
  })

  it('reports table structural changes in tables', async () => {
    const oneRow = await parseDocx(
      await createSyntheticDocx([
        { text: 'Intro.' },
        { table: { rows: 1, columns: 2 } },
      ]),
    )
    const twoRows = await parseDocx(
      await createSyntheticDocx([
        { text: 'Intro.' },
        { table: { rows: 2, columns: 2 } },
      ]),
    )
    const noTable = await parseDocx(
      await createSyntheticDocx([{ text: 'Intro.' }]),
    )

    const modified = compareOoxmlDocuments(oneRow, twoRows)
    expect(modified.tables).toHaveLength(1)
    expect(modified.tables[0]).toMatchObject({
      kind: 'modified',
      storyPartName: 'word/document.xml',
      fromTableIndex: 0,
      toTableIndex: 0,
      fromRowCount: 1,
      toRowCount: 2,
      fromCellCount: 2,
      toCellCount: 4,
    })
    expect(modified.tables[0]?.fromXml).toContain('<w:tbl>')
    expect(modified.tables[0]?.toXml).toContain('<w:tbl>')
    expect(modified.summary.tables).toEqual({
      total: 1,
      unchanged: 0,
      added: 0,
      removed: 0,
      modified: 1,
    })

    const added = compareOoxmlDocuments(noTable, oneRow)
    expect(added.tables[0]).toMatchObject({
      kind: 'added',
      fromTableIndex: null,
      toTableIndex: 0,
      fromRowCount: 0,
      toRowCount: 1,
      fromCellCount: 0,
      toCellCount: 2,
    })
    expect(added.summary.tables.added).toBe(1)

    const removed = compareOoxmlDocuments(oneRow, noTable)
    expect(removed.tables[0]).toMatchObject({
      kind: 'removed',
      fromTableIndex: 0,
      toTableIndex: null,
      fromRowCount: 1,
      toRowCount: 0,
      fromCellCount: 2,
      toCellCount: 0,
    })
    expect(removed.summary.tables.removed).toBe(1)
  })

  it('pairs a single edited paragraph by similarity with word deltas', async () => {
    const from = await parseDocx(
      await createSyntheticDocx(['Alpha beta gamma.', 'Stable paragraph.']),
    )
    const to = await parseDocx(
      await createSyntheticDocx(['Alpha beta delta.', 'Stable paragraph.']),
    )
    const comparison = compareOoxmlDocuments(from, to)

    expect(comparison.paragraphs).toHaveLength(2)
    expect(comparison.paragraphs[0]).toMatchObject({
      kind: 'modified',
      alignment: 'similarity',
      fromText: 'Alpha beta gamma.',
      toText: 'Alpha beta delta.',
      formatChanged: false,
    })
    expect(comparison.paragraphs[0]?.deltas).toEqual([
      { kind: 'unchanged', text: 'Alpha beta ' },
      { kind: 'removed', text: 'gamma' },
      { kind: 'added', text: 'delta' },
      { kind: 'unchanged', text: '.' },
    ])
    expect(comparison.paragraphs[1]).toMatchObject({
      kind: 'unchanged',
      alignment: 'text',
    })
    expect(comparison.summary).toMatchObject({
      totalParagraphs: 2,
      unchanged: 1,
      modified: 1,
      added: 0,
      removed: 0,
    })
  })

  it('pairs a lone edited paragraph using the lower single-gap similarity threshold', async () => {
    const from = await parseDocx(
      await createSyntheticDocx(['Alpha beta gamma.']),
    )
    const to = await parseDocx(
      await createSyntheticDocx(['Alpha beta delta epsilon zeta eta.']),
    )
    const comparison = compareOoxmlDocuments(from, to)

    expect(comparison.paragraphs).toHaveLength(1)
    expect(comparison.paragraphs[0]).toMatchObject({
      kind: 'modified',
      alignment: 'similarity',
      fromText: 'Alpha beta gamma.',
      toText: 'Alpha beta delta epsilon zeta eta.',
    })
    expect(comparison.summary).toMatchObject({
      unchanged: 0,
      modified: 1,
      added: 0,
      removed: 0,
    })
  })

  it('pairs a lone same-position paragraph with weak positive token overlap', async () => {
    const from = await parseDocx(
      await createSyntheticDocx(['Alpha beta gamma delta.']),
    )
    const to = await parseDocx(
      await createSyntheticDocx(['Alpha epsilon zeta eta.']),
    )
    const comparison = compareOoxmlDocuments(from, to)

    expect(comparison.paragraphs).toHaveLength(1)
    expect(comparison.paragraphs[0]).toMatchObject({
      kind: 'modified',
      alignment: 'similarity',
    })
    expect(comparison.summary).toMatchObject({
      modified: 1,
      added: 0,
      removed: 0,
    })
  })

  it('pairs two edited paragraphs in one similarity gap', async () => {
    const from = await parseDocx(
      await createSyntheticDocx(['Alpha beta gamma.', 'Delta epsilon zeta.']),
    )
    const to = await parseDocx(
      await createSyntheticDocx(['Alpha beta delta.', 'Delta epsilon eta.']),
    )
    const comparison = compareOoxmlDocuments(from, to)

    expect(comparison.paragraphs).toHaveLength(2)
    expect(
      comparison.paragraphs.map((item) => ({
        kind: item.kind,
        alignment: item.alignment,
        fromText: item.fromText,
        toText: item.toText,
      })),
    ).toEqual([
      {
        kind: 'modified',
        alignment: 'similarity',
        fromText: 'Alpha beta gamma.',
        toText: 'Alpha beta delta.',
      },
      {
        kind: 'modified',
        alignment: 'similarity',
        fromText: 'Delta epsilon zeta.',
        toText: 'Delta epsilon eta.',
      },
    ])
    expect(comparison.summary).toMatchObject({
      unchanged: 0,
      modified: 2,
      added: 0,
      removed: 0,
    })
  })

  it('matches an edited neighbour across an insertion without crossing anchors', async () => {
    const from = await parseDocx(
      await createSyntheticDocx([
        'Opening clause alpha beta.',
        'Middle clause gamma delta.',
        'Closing clause epsilon zeta.',
      ]),
    )
    const to = await parseDocx(
      await createSyntheticDocx([
        'Opening clause alpha beta.',
        'Inserted unrelated paragraph.',
        'Middle clause gamma altered.',
        'Closing clause epsilon zeta.',
      ]),
    )
    const comparison = compareOoxmlDocuments(from, to)

    expect(
      comparison.paragraphs.map((item) => ({
        kind: item.kind,
        alignment: item.alignment,
        fromText: item.fromText,
        toText: item.toText,
      })),
    ).toEqual([
      {
        kind: 'unchanged',
        alignment: 'text',
        fromText: 'Opening clause alpha beta.',
        toText: 'Opening clause alpha beta.',
      },
      {
        kind: 'added',
        alignment: 'none',
        fromText: '',
        toText: 'Inserted unrelated paragraph.',
      },
      {
        kind: 'modified',
        alignment: 'similarity',
        fromText: 'Middle clause gamma delta.',
        toText: 'Middle clause gamma altered.',
      },
      {
        kind: 'unchanged',
        alignment: 'text',
        fromText: 'Closing clause epsilon zeta.',
        toText: 'Closing clause epsilon zeta.',
      },
    ])
    expect(comparison.summary).toMatchObject({
      unchanged: 2,
      added: 1,
      removed: 0,
      modified: 1,
    })
  })

  it('leaves a completely rewritten paragraph removed and added', async () => {
    const from = await parseDocx(
      await createSyntheticDocx([
        'Original alpha beta gamma.',
        'Stable paragraph.',
      ]),
    )
    const to = await parseDocx(
      await createSyntheticDocx([
        'Completely unrelated replacement text.',
        'Stable paragraph.',
      ]),
    )
    const comparison = compareOoxmlDocuments(from, to)

    expect(comparison.paragraphs.some((item) => item.kind === 'modified')).toBe(
      false,
    )
    expect(
      comparison.paragraphs
        .filter((item) => item.kind === 'added')
        .map((item) => ({ text: item.text, alignment: item.alignment })),
    ).toEqual([
      { text: 'Completely unrelated replacement text.', alignment: 'none' },
    ])
    expect(
      comparison.paragraphs
        .filter((item) => item.kind === 'removed')
        .map((item) => ({ text: item.text, alignment: item.alignment })),
    ).toEqual([{ text: 'Original alpha beta gamma.', alignment: 'none' }])
    expect(comparison.summary).toMatchObject({
      unchanged: 1,
      added: 1,
      removed: 1,
      modified: 0,
    })
  })

  it('leaves equally similar candidates unmatched instead of guessing', async () => {
    const from = await parseDocx(
      await createSyntheticDocx(['Alpha beta.', 'Alpha gamma.']),
    )
    const to = await parseDocx(await createSyntheticDocx(['Alpha beta gamma.']))
    const comparison = compareOoxmlDocuments(from, to)

    expect(comparison.paragraphs.some((item) => item.kind === 'modified')).toBe(
      false,
    )
    expect(
      comparison.paragraphs.filter((item) => item.kind === 'removed'),
    ).toHaveLength(2)
    expect(
      comparison.paragraphs.filter((item) => item.kind === 'added'),
    ).toHaveLength(1)
    expect(comparison.summary).toMatchObject({
      added: 1,
      removed: 2,
      modified: 0,
    })
  })

  it('never silently matches ambiguous duplicate paragraphs', async () => {
    const from = await parseDocx(await createSyntheticDocx(['Same.', 'Same.']))
    const to = await parseDocx(await createSyntheticDocx(['Same.', 'Changed.']))
    const comparison = compareOoxmlDocuments(from, to)

    expect(comparison.paragraphs.some((item) => item.kind === 'modified')).toBe(
      false,
    )
    const added = comparison.paragraphs.filter((item) => item.kind === 'added')
    const removed = comparison.paragraphs.filter(
      (item) => item.kind === 'removed',
    )
    expect(added.map((item) => item.text)).toEqual(['Same.', 'Changed.'])
    expect(removed.map((item) => item.text)).toEqual(['Same.', 'Same.'])
    expect(comparison.summary).toMatchObject({
      added: 2,
      removed: 2,
      modified: 0,
    })
    expect(comparison.equal).toBe(false)
  })

  it('surfaces tracked change author, date, and ooxmlId in attributedChanges', async () => {
    const bytes = await createSyntheticDocx([
      { text: 'Clause one remains.', paraId: 'AAAAAAAA' },
      { text: 'Unchanged.', paraId: 'BBBBBBBB' },
    ])
    const from = await parseDocx(bytes)
    const next = await parseDocx(bytes)
    const run = paragraphsOf(next)[0]?.runs[0]
    if (!run) throw new Error('Source run is missing.')

    applyDocumentEdits(
      next,
      [
        {
          type: 'replace_run_text',
          runId: run.id,
          text: 'Clause one persists.',
        },
      ],
      { author: AUTHOR, date: FIXED_DATE },
    )
    const to = await parseDocx(await serialiseDocx(next))
    const comparison = compareOoxmlDocuments(from, to)

    expect(comparison.attributedChanges).toHaveLength(2)
    expect(
      comparison.attributedChanges.map((change) => ({
        elementName: change.elementName,
        kind: change.kind,
        text: change.text,
        author: change.author,
        date: change.date,
        introducedInTarget: change.introducedInTarget,
        paragraphId: change.paragraphId,
      })),
    ).toEqual([
      {
        elementName: 'del',
        kind: 'delete',
        text: 'remains.',
        author: AUTHOR,
        date: FIXED_DATE,
        introducedInTarget: true,
        paragraphId: 'para-w14-AAAAAAAA',
      },
      {
        elementName: 'ins',
        kind: 'insert',
        text: 'persists.',
        author: AUTHOR,
        date: FIXED_DATE,
        introducedInTarget: true,
        paragraphId: 'para-w14-AAAAAAAA',
      },
    ])
    for (const change of comparison.attributedChanges) {
      expect(change.storyPartName).toBe('word/document.xml')
      expect(change.ooxmlId).toBeDefined()
    }
    expect(
      comparison.attributedChanges.map((change) => change.ooxmlId),
    ).toEqual(['0', '1'])
    expect(comparison.summary.trackedChanges).toBe(2)
  })

  it('includes tracked changes present only in the from document', async () => {
    const baseBytes = await createSyntheticDocx([
      { text: 'Clause one remains.', paraId: 'AAAAAAAA' },
    ])
    const tracked = await parseDocx(baseBytes)
    const run = paragraphsOf(tracked)[0]?.runs[0]
    if (!run) throw new Error('Source run is missing.')
    applyDocumentEdits(
      tracked,
      [
        {
          type: 'replace_run_text',
          runId: run.id,
          text: 'Clause one persists.',
        },
      ],
      { author: AUTHOR, date: FIXED_DATE },
    )
    const from = await parseDocx(await serialiseDocx(tracked))
    const to = await parseDocx(baseBytes)
    const comparison = compareOoxmlDocuments(from, to)

    expect(comparison.attributedChanges).toHaveLength(2)
    for (const change of comparison.attributedChanges) {
      expect(change).toMatchObject({
        author: AUTHOR,
        date: FIXED_DATE,
        introducedInTarget: false,
        removedFromTarget: true,
        storyPartName: 'word/document.xml',
      })
      expect(change.ooxmlId).toBeDefined()
    }
    expect(comparison.summary.trackedChanges).toBe(2)
    expect(comparison.equal).toBe(false)
  })

  it('reports non-story model changes and never reports equal', async () => {
    const bytes = await createSyntheticDocx([
      { text: 'Body paragraph.', paraId: 'AAAAAAAA' },
    ])
    const from = await parseDocx(bytes)
    const to = await parseDocx(bytes)
    to.model.styles.push({
      styleId: 'CustomStyle',
      sourceFragment: '<w:style w:styleId="CustomStyle"/>',
    })
    to.model.numbering.push({
      numberingId: '99',
      sourceFragment: '<w:num w:numId="99"/>',
    })
    to.model.relationships.push({
      sourcePartName: 'word/document.xml',
      id: 'rId999',
      type: 'http://example.com/relationships/custom',
      target: 'custom.xml',
      sourceFragment: '<Relationship Id="rId999"/>',
    })
    to.model.comments.push({
      id: 'comment-1',
      ooxmlId: null,
      author: AUTHOR,
      createdAt: FIXED_DATE,
      body: 'Synthetic comment.',
      bodyTruncated: false,
      paraId: null,
      anchor: null,
      resolved: false,
      parentId: null,
    })
    to.model.markings = {
      ...to.model.markings,
      privileged: !to.model.markings.privileged,
    }
    to.model.preservedXmlFragments.push({
      partName: 'word/document.xml',
      xml: '<w:custom/>',
    })

    const comparison = compareOoxmlDocuments(from, to)
    expect(comparison.nonStoryChanges).toEqual([
      'styles',
      'numbering',
      'relationships',
      'comments',
      'markings',
      'preservedXmlFragments',
    ])
    expect(
      comparison.paragraphs.every((item) => item.kind === 'unchanged'),
    ).toBe(true)
    expect(comparison.equal).toBe(false)
  })

  it('refuses invalid document bytes with invalid_package', async () => {
    const badBytes = encoder.encode('this is not a docx package')
    const snapshot = await makeSnapshot('ver_bad', badBytes)
    await expect(verifySnapshotIntegrity(snapshot)).resolves.toBeUndefined()
    const refusal = await expectRefusal(
      compareVersionSnapshots(snapshot, snapshot, { format: docxFormat }),
      'invalid_package',
      'ver_bad',
    )
    expect(refusal.refusal.versionId).toBe('ver_bad')
  })

  it('emits a notice for undecidable tracked changes and throws in strict mode', async () => {
    const plain = await parseDocx(await createSyntheticDocx(['Keep']))
    const undecidable = await docxWithUndecidableTrackedChange()

    const comparison = compareOoxmlDocuments(plain, undecidable)
    expect(comparison.refusals).toHaveLength(1)
    expect(comparison.refusals[0]).toMatchObject({
      code: 'missing_property_snapshot',
      partName: 'word/document.xml',
    })
    expect(comparison.summary.refusals).toBe(1)
    expect(comparison.attributedChanges).toHaveLength(1)
    expect(comparison.attributedChanges[0]).toMatchObject({
      elementName: 'pPrChange',
      kind: 'property',
      author: AUTHOR,
      date: '2026-01-15T10:00:00Z',
      ooxmlId: '6',
      undecidable: 'missing-property-snapshot',
      introducedInTarget: true,
    })
    expect(comparison.equal).toBe(false)

    const refusal = captureRefusal(
      () => compareOoxmlDocuments(plain, undecidable, { strict: true }),
      'missing_property_snapshot',
    )
    expect(refusal.refusal.partName).toBe('word/document.xml')
  })
})
