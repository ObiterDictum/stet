import { describe, expect, it } from 'bun:test'
import { createSyntheticDocx } from '@scribo/ooxml'
import JSZip from 'jszip'

import { corpusDocument } from '../test/corpus'
import { corpusManifest } from '../test/corpus'
import { TrackerRefusalError } from './errors'
import { markdownFormat } from './formats/markdown'
import type { ReturnedDraftReview } from './returned-draft'
import { createInMemoryVersionStore } from './storage'
import { createHistoryTracker } from './tracker'
import { docxFormat } from './formats/docx/format'

const THEM = 'w:author="Counterparty" w:date="2026-03-01T09:00:00Z"'
const US = 'w:author="Us" w:date="2026-02-01T09:00:00Z"'

const run = (text: string) =>
  `<w:r><w:t xml:space="preserve">${text}</w:t></w:r>`
const para = (...content: string[]) => `<w:p>${content.join('')}</w:p>`
const ins = (text: string, id = 1, who = THEM) =>
  `<w:ins w:id="${String(id)}" ${who}>${run(text)}</w:ins>`
const del = (text: string, id = 2, who = THEM) =>
  `<w:del w:id="${String(id)}" ${who}><w:r><w:delText xml:space="preserve">${text}</w:delText></w:r></w:del>`
const mark = (kind: 'ins' | 'del') =>
  `<w:pPr><w:rPr><w:${kind} w:id="90" ${THEM}/></w:rPr></w:pPr>`

async function docx(...paragraphs: string[]): Promise<Uint8Array> {
  const zip = await JSZip.loadAsync(await createSyntheticDocx(['x']))
  const xml = await zip.file('word/document.xml')!.async('string')
  zip.file(
    'word/document.xml',
    xml.replace(/<w:p[ >].*<\/w:p>/su, () => paragraphs.join('')),
  )
  return zip.generateAsync({ type: 'uint8array' })
}

const TITLE = para(run('Services agreement between the parties.'))
const FEE = para(run('The fee is ten pounds per month.'))
const TERM = para(run('The term is two years from signature.'))
const LAW = para(run('English law governs this agreement.'))

async function setUp(...versions: Uint8Array[]) {
  const store = createInMemoryVersionStore()
  const tracker = createHistoryTracker(store, { format: docxFormat })
  let baseVersionId: string | null = null
  for (const bytes of versions) {
    const meta = await tracker.saveVersion({
      documentId: 'doc',
      baseVersionId,
      bytes,
      reason: null,
    })
    baseVersionId = meta.versionId
  }
  return tracker
}

async function reviewOf(sent: Uint8Array, returned: Uint8Array) {
  const tracker = await setUp(sent)
  return tracker.reviewReturnedDraft({ documentId: 'doc', bytes: returned })
}

const untracked = (review: ReturnedDraftReview) =>
  review.untrackedChanges.map(({ kind, fromText, toText }) => [
    kind,
    fromText,
    toText,
  ])

describe('returned draft: tracked and untracked changes', () => {
  it('finds nothing untracked when every edit is tracked', async () => {
    const review = await reviewOf(
      await docx(TITLE, FEE, TERM, LAW),
      await docx(
        TITLE,
        para(
          run('The fee is '),
          del('ten'),
          ins('twenty'),
          run(' pounds per month.'),
        ),
        para(mark('ins'), ins('A new clause.', 3)),
        TERM,
        para(mark('del'), del('English law governs this agreement.', 4)),
        para(ins('Signed.', 5)),
      ),
    )
    expect(review.complete).toBe(true)
    expect(untracked(review)).toEqual([])
    expect(review.trackedChanges.map((change) => change.text)).toContain(
      'twenty',
    )
  })

  it('does not report a tracked paragraph split as untracked', async () => {
    const review = await reviewOf(
      await docx(TITLE, FEE),
      await docx(
        TITLE,
        para(mark('ins'), run('The fee is ten ')),
        para(run('pounds per month.')),
      ),
    )
    expect(review.complete).toBe(true)
    expect(untracked(review)).toEqual([])
  })

  it('reports an edit hidden beside a tracked one', async () => {
    const review = await reviewOf(
      await docx(TITLE, FEE, TERM, LAW),
      await docx(
        TITLE,
        para(
          run('The fee is '),
          del('ten'),
          ins('twelve'),
          run(' pounds per month.'),
        ),
        para(run('The term is five years from signature.')),
        LAW,
      ),
    )
    expect(review.trackedChanges).toHaveLength(2)
    expect(untracked(review)).toEqual([
      [
        'modified',
        'The term is two years from signature.',
        'The term is five years from signature.',
      ],
    ])
  })

  it('reports an untracked edit inside a paragraph that also has tracked edits', async () => {
    const review = await reviewOf(
      await docx(TITLE, FEE),
      await docx(
        TITLE,
        para(
          run('The fee is '),
          del('ten'),
          ins('twelve'),
          run(' pounds per week.'),
        ),
      ),
    )
    expect(untracked(review)).toEqual([
      [
        'modified',
        'The fee is ten pounds per month.',
        'The fee is ten pounds per week.',
      ],
    ])
  })

  it('ignores the way an editor splits runs on save', async () => {
    const review = await reviewOf(
      await docx(TITLE, FEE),
      await docx(
        TITLE,
        para(run('The fee '), run('is ten '), run('pounds per month.')),
      ),
    )
    expect(untracked(review)).toEqual([])
    expect(review.complete).toBe(true)
  })

  it('ignores markers an editor adds on save, but not a style change', async () => {
    const sent = await docx(TITLE, FEE)
    const text = 'The fee is ten pounds per month.'
    const resaved = await reviewOf(
      sent,
      await docx(
        TITLE,
        `<w:p w:rsidR="00AB12CD"><w:pPr><w:rPr></w:rPr></w:pPr><w:bookmarkStart w:id="0" w:name="_GoBack"/><w:bookmarkEnd w:id="0"/><w:proofErr w:type="spellStart"/>${run(text)}<w:proofErr w:type="spellEnd"/></w:p>`,
      ),
    )
    expect(untracked(resaved)).toEqual([])
    const restyled = await reviewOf(
      sent,
      await docx(
        TITLE,
        para('<w:pPr><w:pStyle w:val="Heading1"/></w:pPr>', run(text)),
      ),
    )
    expect(untracked(restyled)).toEqual([['reformatted', text, text]])
  })

  it('matches repeated text and blank lines in order', async () => {
    const reserved = para(run('[Reserved]'))
    const blank = para()
    const review = await reviewOf(
      await docx(TITLE, blank, reserved, FEE, blank, reserved, blank, LAW),
      await docx(
        TITLE,
        blank,
        reserved,
        FEE,
        para(mark('ins'), ins('A new clause.')),
        blank,
        reserved,
        blank,
        LAW,
      ),
    )
    expect(untracked(review)).toEqual([])
    expect(review.untrackedMoves).toEqual([])
  })

  it('reports a clause moved without tracking', async () => {
    const review = await reviewOf(
      await docx(TITLE, FEE, TERM, LAW),
      await docx(TITLE, TERM, LAW, FEE),
    )
    expect(untracked(review)).toEqual([])
    expect(review.untrackedMoves).toEqual([
      {
        storyPartName: 'word/document.xml',
        text: 'The fee is ten pounds per month.',
      },
    ])
  })

  it('reports one untracked removal of repeated text', async () => {
    const reserved = para(run('[Reserved]'))
    const review = await reviewOf(
      await docx(TITLE, reserved, FEE, reserved),
      await docx(TITLE, reserved, FEE),
    )
    expect(untracked(review)).toEqual([['removed', '[Reserved]', '']])
  })

  it('reports our own pending change being accepted or rejected', async () => {
    const pending = para(
      run('The fee is ten pounds per month'),
      ins(' plus VAT', 7, US),
      run('.'),
    )
    const sent = await docx(TITLE, pending)
    const accepted = await reviewOf(
      sent,
      await docx(TITLE, para(run('The fee is ten pounds per month plus VAT.'))),
    )
    expect(accepted.settledChanges.map((change) => change.text)).toEqual([
      ' plus VAT',
    ])
    expect(untracked(accepted)).toHaveLength(1)

    const rejected = await reviewOf(sent, await docx(TITLE, FEE))
    expect(rejected.settledChanges).toHaveLength(1)
    expect(untracked(rejected)).toEqual([])
  })

  it('recognises our pending change after its id is renumbered', async () => {
    const pending = (id: number) => para(run('Fee'), ins(' plus VAT', id, US))
    const review = await reviewOf(
      await docx(TITLE, pending(7)),
      await docx(TITLE, pending(4021)),
    )
    expect(review.trackedChanges).toEqual([])
    expect(review.settledChanges).toEqual([])
  })

  it('is never complete when a mark cannot be applied', async () => {
    const badFormat = `<w:r><w:rPr><w:b/><w:rPrChange w:id="5" ${THEM}><w:unknown/></w:rPrChange></w:rPr><w:t>Bold</w:t></w:r>`
    const review = await reviewOf(
      await docx(TITLE, FEE),
      await docx(TITLE, FEE, para(badFormat, ins(' extra', 6))),
    )
    expect(review.complete).toBe(false)
    expect(review.unresolved).toHaveLength(1)
  })

  it('checks the text of paragraphs a tracked change joins', async () => {
    const joined = async (fee: string) =>
      reviewOf(
        await docx(TITLE, FEE, TERM),
        await docx(TITLE, para(mark('del'), run(fee)), TERM),
      )
    const honest = await joined('The fee is ten pounds per month.')
    expect(untracked(honest)).toEqual([])
    expect(honest.complete).toBe(true)
    const altered = await joined('The fee is two pounds per month.')
    expect(untracked(altered)).not.toEqual([])
    expect(altered.complete).toBe(true)
  })
})

const cell = (...content: string[]) =>
  `<w:tc><w:tcPr><w:tcW w:w="2000" w:type="dxa"/></w:tcPr>${content.join('')}</w:tc>`
const row = (properties: string, ...cells: string[]) =>
  `<w:tr>${properties}${cells.join('')}</w:tr>`
const table = (...rows: string[]) =>
  `<w:tbl><w:tblPr/><w:tblGrid><w:gridCol w:w="2000"/><w:gridCol w:w="2000"/></w:tblGrid>${rows.join('')}</w:tbl>`

const fieldMark = (type: 'begin' | 'separate' | 'end') =>
  `<w:r><w:fldChar w:fldCharType="${type}"/></w:r>`
const fieldResult = (value: string) =>
  `<w:r><w:rPr><w:noProof/></w:rPr><w:t>${value}</w:t></w:r>`
const field = (code: string, result: string) =>
  `${fieldMark('begin')}<w:r><w:instrText xml:space="preserve"> ${code} </w:instrText></w:r>${fieldMark('separate')}${result}${fieldMark('end')}`
const simpleField = (code: string, result: string) =>
  `<w:fldSimple w:instr=" ${code} ">${result}</w:fldSimple>`

type Header = { type: 'default' | 'first' | 'even'; content: string }

async function docxWithHeaders(...headers: Header[]): Promise<Uint8Array> {
  const zip = await JSZip.loadAsync(await docx(TITLE, FEE))
  const edit = async (part: string, from: RegExp, to: string) => {
    const xml = await zip.file(part)!.async('string')
    expect(xml).toMatch(from)
    zip.file(
      part,
      xml.replace(from, () => to),
    )
  }
  const namespaces =
    'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"'
  headers.forEach(({ content }, index) => {
    zip.file(
      `word/header${String(index + 1)}.xml`,
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:hdr ${namespaces}>${content}</w:hdr>`,
    )
  })
  const each = (write: (header: Header, number: string) => string) =>
    headers.map((header, index) => write(header, String(index + 1))).join('')
  await edit(
    '[Content_Types].xml',
    /<\/Types>/u,
    `${each((_, number) => `<Override PartName="/word/header${number}.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.header+xml"/>`)}</Types>`,
  )
  zip.file(
    'word/_rels/document.xml.rels',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${each((_, number) => `<Relationship Id="rIdHeader${number}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/header" Target="header${number}.xml"/>`)}</Relationships>`,
  )
  await edit(
    'word/document.xml',
    /<w:sectPr\s*\/>/u,
    `<w:sectPr xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">${each(({ type }, number) => `<w:headerReference w:type="${type}" r:id="rIdHeader${number}"/>`)}</w:sectPr>`,
  )
  return zip.generateAsync({ type: 'uint8array' })
}

describe('returned draft: saved again by Word', () => {
  it('ignores comments added or renumbered', async () => {
    const text = 'The fee is ten pounds per month.'
    const commented = (id: number) =>
      para(
        `<w:commentRangeStart w:id="${String(id)}"/>`,
        run(text),
        `<w:commentRangeEnd w:id="${String(id)}"/>`,
        `<w:r><w:rPr><w:rStyle w:val="CommentReference"/></w:rPr><w:commentReference w:id="${String(id)}"/></w:r>`,
      )
    const added = await reviewOf(
      await docx(TITLE, FEE),
      await docx(TITLE, commented(0)),
    )
    expect(untracked(added)).toEqual([])
    const renumbered = await reviewOf(
      await docx(TITLE, commented(0)),
      await docx(TITLE, commented(4)),
    )
    expect(untracked(renumbered)).toEqual([])
  })

  it('reads a tracked new table row, and text hidden in one', async () => {
    const first = row('', cell(para(run('Rent'))), cell(para(run('Ten'))))
    const rowMark = `<w:trPr><w:ins w:id="80" ${THEM}/></w:trPr>`
    const returned = (amount: string) =>
      docx(
        TITLE,
        table(
          first,
          row(
            rowMark,
            cell(para(mark('ins'), ins('Deposit', 81))),
            cell(para(mark('ins'), amount)),
          ),
        ),
        LAW,
      )
    const sent = await docx(TITLE, table(first), LAW)
    const honest = await reviewOf(sent, await returned(ins('Twenty', 82)))
    expect(honest.unresolved).toEqual([])
    expect(honest.complete).toBe(true)
    expect(untracked(honest)).toEqual([])
    expect(honest.trackedChanges.map((change) => change.text)).toEqual([
      '',
      '',
      'Deposit',
      '',
      'Twenty',
    ])
    const hidden = await reviewOf(sent, await returned(run('Twenty')))
    expect(hidden.complete).toBe(true)
    expect(JSON.stringify(untracked(hidden))).toContain('Twenty')
  })

  it('matches an edited header past the blank ones Word adds', async () => {
    const review = await reviewOf(
      await docxWithHeaders({
        type: 'default',
        content: para(run('Draft for discussion')),
      }),
      await docxWithHeaders(
        { type: 'even', content: para() },
        { type: 'default', content: para(run('Draft for signature')) },
        { type: 'first', content: para() },
      ),
    )
    expect(untracked(review)).toEqual([
      ['modified', 'Draft for discussion', 'Draft for signature'],
    ])
  })

  it('still reports a header that was emptied', async () => {
    const review = await reviewOf(
      await docxWithHeaders({
        type: 'default',
        content: para(run('Draft for discussion')),
      }),
      await docxWithHeaders({ type: 'default', content: para() }),
    )
    expect(untracked(review)).toEqual([['removed', 'Draft for discussion', '']])
  })

  it.each(['PAGE', 'NUMPAGES', 'SECTIONPAGES', 'PAGEREF _Ref1 \\h'])(
    'ignores a new value of the page field %s',
    async (code) => {
      const page = (content: string) => para(run('Page '), content, run('.'))
      const saved = [
        field(code, '<w:r><w:t xml:space="preserve"></w:t></w:r>'),
        field(code, run('1')),
        field(code, fieldResult('12')),
        simpleField(code, run('1')),
        simpleField(code, fieldResult('12')),
      ]
      for (const before of saved) {
        for (const after of saved) {
          const review = await reviewOf(
            await docx(TITLE, page(before)),
            await docx(TITLE, page(after)),
          )
          expect(untracked(review)).toEqual([])
        }
      }
    },
  )

  it('ignores a new page number in a header', async () => {
    const header = (value: string) =>
      docxWithHeaders({
        type: 'default',
        content: para(run('Page '), field('PAGE', run(value))),
      })
    const review = await reviewOf(await header('1'), await header('2'))
    expect(untracked(review)).toEqual([])
  })

  it('ignores a page number recalculated with tracking on', async () => {
    const review = await reviewOf(
      await docx(TITLE, para(run('Page '), field('PAGE', run('1')))),
      await docx(
        TITLE,
        para(run('Page '), field('PAGE', `${del('3')}${ins('4')}`)),
      ),
    )
    expect(review.complete).toBe(true)
    expect(untracked(review)).toEqual([])
  })

  it('reports a page field typed over, and other fields', async () => {
    const page = (...content: string[]) =>
      docx(TITLE, para(run('Page '), ...content))
    const typed = await reviewOf(
      await page(field('PAGE', run('1'))),
      await page(run('1')),
    )
    expect(untracked(typed)).toEqual([['modified', 'Page [PAGE]', 'Page 1']])
    const amount = await reviewOf(
      await page(field('REF fee', run('10'))),
      await page(field('REF fee', run('20'))),
    )
    expect(untracked(amount)).toEqual([['modified', 'Page 10', 'Page 20']])
  })

  it('does not report a page field deleted with tracking on', async () => {
    const deleted = field('PAGE', run('1'))
      .replaceAll('w:instrText', 'w:delInstrText')
      .replaceAll('w:t>', 'w:delText>')
      .replaceAll('w:t ', 'w:delText ')
    const review = await reviewOf(
      await docx(TITLE, para(run('Page '), field('PAGE', run('2')))),
      await docx(
        TITLE,
        para(run('Page '), `<w:del w:id="3" ${THEM}>${deleted}</w:del>`),
      ),
    )
    expect(review.complete).toBe(true)
    expect(untracked(review)).toEqual([])
  })
})

describe('returned draft: the version it came from', () => {
  const v1 = () => docx(TITLE, FEE)
  const v2 = () => docx(TITLE, FEE, TERM)
  const v3 = () =>
    docx(TITLE, para(run('The fee is thirty pounds per month.')), TERM, LAW)

  it('picks an older version and reports paragraphs changed on both sides', async () => {
    const tracker = await setUp(await v1(), await v2(), await v3())
    const review = await tracker.reviewReturnedDraft({
      documentId: 'doc',
      bytes: await docx(
        TITLE,
        para(
          run('The fee is '),
          del('ten'),
          ins('five'),
          run(' pounds per month.'),
        ),
        TERM,
      ),
    })
    expect(review.base).toMatchObject({
      versionId: 'ver_2',
      match: 'likely',
      ambiguous: false,
    })
    expect(review.latestVersionId).toBe('ver_3')
    expect(review.overlaps).toEqual([
      {
        storyPartName: 'word/document.xml',
        baseText: 'The fee is ten pounds per month.',
        returnedText: 'The fee is five pounds per month.',
        latestText: 'The fee is thirty pounds per month.',
      },
    ])
  })

  it('recognises an unchanged file exactly', async () => {
    const sent = await v2()
    const tracker = await setUp(await v1(), sent, await v3())
    const review = await tracker.reviewReturnedDraft({
      documentId: 'doc',
      bytes: sent,
    })
    expect(review.base).toMatchObject({ versionId: 'ver_2', match: 'exact' })
    expect(untracked(review)).toEqual([])
  })

  it('says when two versions match equally well, and accepts a choice', async () => {
    const tracker = await setUp(await v2(), await v3(), await v2())
    const bytes = await docx(
      TITLE,
      FEE,
      para(
        run('The term is two years from signature'),
        ins(' or later'),
        run('.'),
      ),
    )
    const guessed = await tracker.reviewReturnedDraft({
      documentId: 'doc',
      bytes,
    })
    expect(guessed.base).toMatchObject({ versionId: 'ver_3', ambiguous: true })
    const chosen = await tracker.reviewReturnedDraft({
      documentId: 'doc',
      bytes,
      baseVersionId: 'ver_1',
    })
    expect(chosen.base).toMatchObject({
      versionId: 'ver_1',
      match: 'chosen',
      ambiguous: false,
    })
  })

  it('is uncertain about an unrelated file', async () => {
    const tracker = await setUp(await v2())
    const review = await tracker.reviewReturnedDraft({
      documentId: 'doc',
      bytes: await docx(
        para(run('Minutes of a board meeting held on Tuesday.')),
      ),
    })
    expect(review.base.match).toBe('uncertain')
  })

  it('refuses unknown versions, unknown documents and unreadable files', async () => {
    const tracker = await setUp(await v1())
    const codeOf = async (promise: Promise<unknown>) => {
      try {
        await promise
      } catch (error) {
        return error instanceof TrackerRefusalError ? error.code : error
      }
      return null
    }
    const bytes = await v1()
    expect(
      await codeOf(
        tracker.reviewReturnedDraft({
          documentId: 'doc',
          bytes,
          baseVersionId: 'ver_9',
        }),
      ),
    ).toBe('version_not_found')
    expect(
      await codeOf(tracker.reviewReturnedDraft({ documentId: 'none', bytes })),
    ).toBe('document_not_found')
    expect(
      await codeOf(
        tracker.reviewReturnedDraft({
          documentId: 'doc',
          bytes: new Uint8Array([1, 2, 3]),
        }),
      ),
    ).toBe('invalid_package')
  })
})

describe('returned draft: sample documents', () => {
  it.each(corpusManifest.map((profile) => profile.id))(
    'finds nothing in a repackaged copy of %s',
    async (profileId) => {
      const bytes = await corpusDocument(profileId)
      const zip = await JSZip.loadAsync(bytes)
      zip.file('docProps/extra.txt', 'x')
      const review = await reviewOf(
        bytes,
        await zip.generateAsync({ type: 'uint8array' }),
      )
      expect(review).toMatchObject({
        trackedChanges: [],
        settledChanges: [],
        untrackedChanges: [],
        untrackedMoves: [],
        complete: true,
      })
    },
  )
})

describe('returned draft: formats without revision marks', () => {
  it('reports every difference as untracked', async () => {
    const tracker = createHistoryTracker(createInMemoryVersionStore(), {
      format: markdownFormat,
    })
    const text = (value: string) => new TextEncoder().encode(value)
    await tracker.saveVersion({
      documentId: 'book',
      baseVersionId: null,
      bytes: text('# One\n\nIt was a dark night.'),
      reason: null,
    })
    const review = await tracker.reviewReturnedDraft({
      documentId: 'book',
      bytes: text('# One\n\nIt was a bright night.'),
    })
    expect(untracked(review)).toEqual([
      ['modified', 'It was a dark night.', 'It was a bright night.'],
    ])
    expect(review.complete).toBe(true)
  })
})
