import { describe, expect, it } from 'bun:test'
import { parseDocx } from '@scribo/ooxml'
import JSZip from 'jszip'

import { alignDrafts } from './combine-drafts'
import { docxFormat } from './formats/docx/format'
import type { CombineChoice } from './model'

const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
const R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
const NAMESPACES = `xmlns:w="${W}" xmlns:r="${R}" xmlns:w14="http://schemas.microsoft.com/office/word/2010/wordml"`
const TYPE = 'application/vnd.openxmlformats-officedocument.wordprocessingml'

type Parts = {
  footnotes?: string
  comments?: string
  numbering?: string
  styles?: string
  header?: string
  links?: Record<string, string>
}

async function docx(body: string, parts: Parts = {}) {
  const zip = new JSZip()
  const types: string[] = []
  const relationships = Object.entries(parts.links ?? {}).map(
    ([id, target]) =>
      `<Relationship Id="${id}" Type="${R}/hyperlink" Target="${target}" TargetMode="External"/>`,
  )
  for (const [name, root, content] of [
    ['footnotes', 'footnotes', parts.footnotes],
    ['comments', 'comments', parts.comments],
    ['numbering', 'numbering', parts.numbering],
    ['styles', 'styles', parts.styles],
    ['header', 'hdr', parts.header],
  ] as const) {
    if (content === undefined) continue
    zip.file(
      `word/${name}.xml`,
      `<w:${root} ${NAMESPACES}>${content}</w:${root}>`,
    )
    types.push(
      `<Override PartName="/word/${name}.xml" ContentType="${TYPE}.${name}+xml"/>`,
    )
    relationships.push(
      `<Relationship Id="rel-${name}" Type="${R}/${name}" Target="${name}.xml"/>`,
    )
  }
  zip.file(
    '[Content_Types].xml',
    `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="${TYPE}.document.main+xml"/>${types.join('')}</Types>`,
  )
  zip.file(
    '_rels/.rels',
    `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${R}/officeDocument" Target="word/document.xml"/></Relationships>`,
  )
  zip.file(
    'word/_rels/document.xml.rels',
    `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${relationships.join('')}</Relationships>`,
  )
  zip.file(
    'word/document.xml',
    `<w:document ${NAMESPACES}><w:body>${body}<w:sectPr>${parts.header === undefined ? '' : '<w:headerReference w:type="default" r:id="rel-header"/>'}<w:pgSz w:w="11906" w:h="16838"/></w:sectPr></w:body></w:document>`,
  )
  return zip.generateAsync({ type: 'uint8array' })
}

const run = (text: string, look = '') =>
  `<w:r>${look ? `<w:rPr>${look}</w:rPr>` : ''}<w:t xml:space="preserve">${text}</w:t></w:r>`
const ins = (text: string) =>
  `<w:ins w:id="1" w:author="Them" w:date="2026-01-01T00:00:00Z">${run(text)}</w:ins>`
const del = (text: string) =>
  `<w:del w:id="2" w:author="Them" w:date="2026-01-01T00:00:00Z"><w:r><w:delText xml:space="preserve">${text}</w:delText></w:r></w:del>`

/** `id|text`, or `id|<w:…` to give what is in the paragraph as XML. */
const p = (line: string) => {
  const at = line.indexOf('|')
  const [id, text] = [line.slice(0, at), line.slice(at + 1)]
  return `<w:p${id ? ` w14:paraId="${id.padStart(8, '0')}"` : ''}>${text.startsWith('<') ? text : text ? run(text) : ''}</w:p>`
}
const ps = (...lines: string[]) => lines.map(p).join('')

const partOf = async (bytes: Uint8Array, name = 'document') =>
  (await (
    await JSZip.loadAsync(bytes)
  )
    .file(`word/${name}.xml`)
    ?.async('string')) ?? ''

async function combine(
  base: string | Uint8Array,
  current: string | Uint8Array,
  draft: string | Uint8Array,
  choices: Record<string, CombineChoice> = {},
) {
  const made = await Promise.all(
    [base, current, draft].map((item) =>
      typeof item === 'string' ? docx(item) : item,
    ),
  )
  const result = await docxFormat.combine!({
    base: made[0]!,
    current: made[1]!,
    draft: made[2]!,
    choices,
    align: alignDrafts,
  })
  const model = result.bytes ? (await parseDocx(result.bytes)).model : null
  return {
    ...result,
    model,
    xml: result.bytes ? await partOf(result.bytes) : '',
    text:
      model?.stories
        .find(({ kind }) => kind === 'document')
        ?.paragraphs.map(({ runs }) => runs.map(({ text }) => text).join('')) ??
      [],
  }
}

const pay = 'The buyer must pay the price within thirty days of the invoice.'
const deliver = 'The seller must deliver the goods to the warehouse.'
const secret = 'Each party must keep the terms of this agreement secret.'
const notices = 'Notices must be sent by first class post.'
const base = ps(`1|${pay}`, `2|${deliver}`, `3|${secret}`, `4|${notices}`)

describe('combining a draft with a newer version', () => {
  it('keeps changes to different clauses', async () => {
    const { text, items } = await combine(
      base,
      base.replace('warehouse', 'factory'),
      base.replace('first class post', 'email'),
    )
    expect(text).toEqual([
      pay,
      deliver.replace('warehouse', 'factory'),
      secret,
      notices.replace('first class post', 'email'),
    ])
    expect(items).toMatchObject([
      { kind: 'changed', bothChanged: false, choice: 'draft' },
    ])
  })

  it('leaves the current version as it is when the draft changed nothing', async () => {
    const current = base.replace('warehouse', 'factory')
    const { xml, items } = await combine(base, current, base)
    expect(items).toEqual([])
    expect(xml).toContain(current)
  })

  it('combines different words of one clause, and says so', async () => {
    const { text, items } = await combine(
      base,
      base.replace('The buyer', 'The purchaser'),
      base.replace('thirty', 'sixty'),
    )
    const both = pay.replace('buyer', 'purchaser').replace('thirty', 'sixty')
    expect(text[0]).toBe(both)
    expect(items).toMatchObject([
      { bothChanged: true, choice: 'combined', combinedText: both },
    ])
    const again = (choice: CombineChoice) =>
      combine(
        base,
        base.replace('The buyer', 'The purchaser'),
        base.replace('thirty', 'sixty'),
        { [items[0]!.id]: choice },
      )
    expect((await again('current')).text[0]).toBe(
      pay.replace('buyer', 'purchaser'),
    )
    expect((await again('draft')).text[0]).toBe(pay.replace('thirty', 'sixty'))
  })

  it('asks about the same words, and gives no document until answered', async () => {
    const sides = [
      base,
      base.replace('thirty', 'fourteen'),
      base.replace('thirty', 'sixty'),
    ] as const
    const asked = await combine(...sides)
    expect(asked.bytes).toBeNull()
    expect(asked.items).toMatchObject([
      {
        choice: null,
        options: ['draft', 'current'],
        baseText: pay,
        currentText: pay.replace('thirty', 'fourteen'),
        draftText: pay.replace('thirty', 'sixty'),
      },
    ])
    const { id } = asked.items[0]!
    expect((await combine(...sides, { [id]: 'draft' })).text[0]).toContain(
      'sixty',
    )
    expect((await combine(...sides, { [id]: 'current' })).text[0]).toContain(
      'fourteen',
    )
  })

  it('asks when the changes are next to each other', async () => {
    const { bytes } = await combine(
      base,
      base.replace('thirty', 'sixty'),
      base.replace('days', 'months'),
    )
    expect(bytes).toBeNull()
  })

  it('asks when one side wrote the clause afresh', async () => {
    const { bytes } = await combine(
      base,
      base.replace(pay, 'Payment of the price falls due on delivery.'),
      base.replace('thirty', 'sixty'),
    )
    expect(bytes).toBeNull()
  })

  it('does not ask when both made the same change', async () => {
    const same = base.replace('thirty', 'sixty')
    const { text, items } = await combine(base, same, same)
    expect(text[0]).toContain('sixty')
    expect(items).toEqual([])
  })

  it('asks when one removed what the other changed', async () => {
    const without = ps(`1|${pay}`, `3|${secret}`, `4|${notices}`)
    const changed = base.replace('warehouse', 'factory')
    for (const [current, draft] of [
      [without, changed],
      [changed, without],
    ] as const) {
      const asked = await combine(base, current, draft)
      expect(asked.items).toMatchObject([{ choice: null, bothChanged: true }])
      const { id } = asked.items[0]!
      const kept = current === changed ? 'current' : 'draft'
      const gone = current === changed ? 'draft' : 'current'
      expect(
        (await combine(base, current, draft, { [id]: kept })).text,
      ).toEqual([pay, deliver.replace('warehouse', 'factory'), secret, notices])
      expect(
        (await combine(base, current, draft, { [id]: gone })).text,
      ).toEqual([pay, secret, notices])
    }
  })

  it('removes, adds and leaves out clauses', async () => {
    const extra = 'This agreement is governed by the law of England.'
    const draft = ps(`1|${pay}`, `3|${secret}`, `4|${notices}`, `9|${extra}`)
    const { text, items } = await combine(base, base, draft)
    expect(text).toEqual([pay, secret, notices, extra])
    expect(items.map(({ kind }) => kind).sort()).toEqual(['added', 'removed'])
    const left = Object.fromEntries(
      items.map(({ id }) => [id, 'current' as const]),
    )
    expect((await combine(base, base, draft, left)).text).toEqual([
      pay,
      deliver,
      secret,
      notices,
    ])
  })

  it('keeps clauses both added in one place, the current one first', async () => {
    const { text } = await combine(
      base,
      ps(`1|${pay}`, '8|Interest runs at four per cent.', `2|${deliver}`),
      ps(`1|${pay}`, '9|Set-off is not allowed here.', `2|${deliver}`),
    )
    expect(text).toEqual([
      pay,
      'Interest runs at four per cent.',
      'Set-off is not allowed here.',
      deliver,
    ])
  })

  it('adds a clause once when both added the same one', async () => {
    const same = ps(`1|${pay}`, '8|Interest runs at four per cent.')
    const { text } = await combine(ps(`1|${pay}`), same, same)
    expect(text).toHaveLength(2)
  })

  it('moves a clause the draft moved, with what the current one says', async () => {
    const { text, items } = await combine(
      base,
      base.replace('thirty', 'sixty'),
      ps(`2|${deliver}`, `3|${secret}`, `9|${pay}`, `4|${notices}`),
    )
    expect(text).toEqual([
      deliver,
      secret,
      pay.replace('thirty', 'sixty'),
      notices,
    ])
    expect(items).toMatchObject([{ kind: 'moved', choice: 'draft' }])
  })

  it('changes a clause where the current version moved it to', async () => {
    const { text } = await combine(
      base,
      ps(`2|${deliver}`, `3|${secret}`, `9|${pay}`, `4|${notices}`),
      base.replace('thirty', 'sixty'),
    )
    expect(text[2]).toBe(pay.replace('thirty', 'sixty'))
    expect(text).toHaveLength(4)
  })

  describe('with a tracked move', () => {
    /** What it says once every tracked change is accepted. */
    const accepted = (xml: string) =>
      [...xml.matchAll(/<w:p[ >].*?<\/w:p>/gsu)]
        .map(([line]) =>
          [...line.matchAll(/<w:t(?: [^>]*)?>([^<]*)/gu)]
            .map(([, words]) => words)
            .join(''),
        )
        .filter((line) => line !== '')
    const wrap = (name: string, text: string, tag = 't') =>
      `<w:${name} w:id="71" w:author="Dana" w:date="2026-01-01T00:00:00Z"><w:r><w:${tag}>${text}</w:${tag}></w:r></w:${name}>`
    const mark = (name: string, id: number) =>
      `<w:pPr><w:rPr><w:${name} w:id="${String(id)}" w:author="Dana" w:date="2026-01-01T00:00:00Z"/></w:rPr></w:pPr>`
    const movedAs = (from: string, to: string, tag: string) =>
      `<w:p w14:paraId="00000001">${mark(from, 81)}${wrap(from, pay, tag)}</w:p>` +
      ps(`2|${deliver}`, `3|${secret}`) +
      `<w:p w14:paraId="00000009">${mark(to, 82)}${wrap(to, pay)}</w:p>` +
      ps(`4|${notices}`)
    const edited = base.replace('thirty', 'sixty')
    const sixty = pay.replace('thirty', 'sixty')

    for (const [name, moved] of [
      ['a move', movedAs('moveFrom', 'moveTo', 't')],
      ['a deletion and an addition', movedAs('del', 'ins', 'delText')],
    ] as const) {
      it(`takes or leaves it whole, made as ${name}`, async () => {
        const { items, bytes, xml } = await combine(base, base, moved)
        expect(items).toMatchObject([{ kind: 'moved', choice: 'draft' }])
        expect(accepted(xml)).toEqual([deliver, secret, pay, notices])
        expect(bytes).not.toBeNull()
        // Word refuses to open a deletion with ordinary text in it.
        expect(xml).toMatch(/<w:del [^>]*><w:r><w:delText/u)
        expect(xml).not.toMatch(/<w:del [^>]*><w:r><w:t[ >]/u)
        const left = await combine(base, base, moved, {
          [items[0]!.id]: 'current',
        })
        expect(accepted(left.xml)).toEqual([pay, deliver, secret, notices])
      })

      it(`never has the clause twice, made as ${name}`, async () => {
        for (const [current, draft] of [
          [edited, moved],
          [moved, edited],
        ] as const) {
          const { items } = await combine(base, current, draft)
          expect(items).toMatchObject([
            {
              choice: null,
              bothChanged: true,
              moved: draft === moved,
              undoesMove: current === moved,
              currentText: current === moved ? pay : sixty,
              draftText: draft === moved ? pay : sixty,
            },
          ])
          for (const choice of ['current', 'draft'] as const) {
            const { xml } = await combine(base, current, draft, {
              [items[0]!.id]: choice,
            })
            const takesMove = (choice === 'draft') === (draft === moved)
            expect(accepted(xml)).toEqual(
              takesMove
                ? [deliver, secret, pay, notices]
                : [sixty, deliver, secret, notices],
            )
          }
        }
      })

      it(`leaves it alone in the current version, made as ${name}`, async () => {
        const { items, xml } = await combine(base, moved, base)
        expect(items).toEqual([])
        expect(accepted(xml)).toEqual([deliver, secret, pay, notices])
      })
    }
  })

  it('does not mistake renumbered tracked changes for a change', async () => {
    const added = (mark: number, text: number) =>
      `<w:p w14:paraId="00000005"><w:pPr><w:rPr><w:ins w:id="${String(mark)}" w:author="Dana" w:date="2026-01-01T00:00:00Z"/></w:rPr></w:pPr><w:ins w:id="${String(text)}" w:author="Dana" w:date="2026-01-01T00:00:00Z"><w:r><w:t>The law of England applies.</w:t></w:r></w:ins></w:p>`
    const { items } = await combine(
      base + added(6, 7),
      base + added(6, 7),
      base + added(7, 8),
    )
    expect(items).toEqual([])
  })

  it('asks when both moved a clause to different places', async () => {
    const { items, bytes } = await combine(
      base,
      ps(`2|${deliver}`, `9|${pay}`, `3|${secret}`, `4|${notices}`),
      ps(`2|${deliver}`, `3|${secret}`, `4|${notices}`, `8|${pay}`),
    )
    expect(bytes).toBeNull()
    expect(items).toMatchObject([{ kind: 'moved', choice: null }])
  })

  it('does not repeat words when one side split or joined a clause', async () => {
    const [one, two] = [
      'The seller must insure the goods in transit.',
      'The buyer must inspect them on arrival at the dock.',
    ]
    const whole = ps(`1|${pay}`, `2|${one} ${two}`, `3|${secret}`)
    const split = ps(`1|${pay}`, `9|${one}`, `2|${two}`, `3|${secret}`)
    const reworded = (xml: string) => xml.replace('transit', 'storage')
    const cases = [
      [whole, reworded(whole), split],
      [whole, split, reworded(whole)],
      [split, reworded(split), whole],
      [split, whole, reworded(split)],
    ] as const
    for (const [from, current, draft] of cases) {
      const asked = await combine(from, current, draft)
      expect(asked.items).toHaveLength(1)
      for (const [choice, expected] of [
        ['current', current],
        ['draft', draft],
      ] as const) {
        const { text } = await combine(from, current, draft, {
          [asked.items[0]!.id]: choice,
        })
        expect(ps(...text.map((item) => `|${item}`))).toBe(
          expected.replace(/ w14:paraId="\w+"/gu, ''),
        )
      }
    }
  })

  it('refuses a choice about something that is not there', async () => {
    await expect(
      combine(base, base, base, { 'document/7': 'draft' }),
    ).rejects.toThrow()
  })

  it('keeps blank lines and repeated text out of the list', async () => {
    const lines = ['1|', '2|[Reserved]', `3|${pay}`, '4|', '5|[Reserved]']
    const { items, text } = await combine(
      ps(...lines),
      ps(...lines).replace('thirty', 'sixty'),
      // As Word leaves it when it gives every paragraph a new id.
      ps(...lines.map((line, index) => `A${index}${line.slice(1)}`)),
    )
    expect(items).toEqual([])
    expect(text).toHaveLength(5)
  })
})

describe('combining what is in a clause', () => {
  it('keeps the look of words, and changes to it', async () => {
    const { xml } = await combine(
      ps(`1|${run('The price is ')}${run('ten', '<w:b/>')}${run(' pounds.')}`),
      ps(`1|${run('The fee is ')}${run('ten', '<w:b/>')}${run(' pounds.')}`),
      ps(
        `1|${run('The price is ')}${run('ten', '<w:b/>')}${run(' ')}${run('pounds', '<w:i/>')}${run('.')}`,
      ),
    )
    expect(xml).toContain(
      `${run('ten', '<w:b/>')}${run(' ')}${run('pounds', '<w:i/>')}${run('.')}`,
    )
    expect(xml).toContain('The fee is ')
  })

  it('ignores how Word splits up and marks its runs', async () => {
    const { items } = await combine(
      ps(`1|${pay}`),
      ps(`1|${pay.replace('thirty', 'sixty')}`),
      `<w:p w14:paraId="00000001" w:rsidR="00AA11BB"><w:r w:rsidRPr="00CC22DD"><w:t xml:space="preserve">The buyer must </w:t></w:r><w:proofErr w:type="spellStart"/>${run(pay.slice('The buyer must '.length), '<w:lang w:val="en-GB"/>')}</w:p>`,
    )
    expect(items).toEqual([])
  })

  it('keeps tracked changes from both sides tracked', async () => {
    const { xml, items } = await combine(
      ps(`1|${pay}`),
      ps(
        `1|${run('The ')}${del('buyer')}${ins('purchaser')}${run(pay.slice('The buyer'.length))}`,
      ),
      ps(
        `1|${run('The buyer must pay the price within ')}${del('thirty')}${ins('sixty')}${run(' days of the invoice.')}`,
      ),
    )
    expect(items).toMatchObject([
      {
        choice: 'combined',
        combinedText: pay
          .replace('buyer', 'purchaser')
          .replace('thirty', 'sixty'),
      },
    ])
    expect(xml.match(/<w:ins /gu)).toHaveLength(2)
    expect(xml.match(/<w:del /gu)).toHaveLength(2)
    const ids = [...xml.matchAll(/<w:(?:ins|del) w:id="(\d+)"/gu)].map(
      ([, id]) => id,
    )
    expect(new Set(ids).size).toBe(4)
  })

  it('takes paragraph formatting from whoever changed it', async () => {
    const look = (properties: string, text = pay) =>
      `<w:p w14:paraId="00000001"><w:pPr>${properties}</w:pPr>${run(text)}</w:p>`
    const { xml, items } = await combine(
      look('<w:jc w:val="left"/>'),
      look('<w:keepNext/><w:jc w:val="left"/>'),
      look('<w:ind w:left="720"/><w:jc w:val="both"/>'),
    )
    expect(xml).toContain(
      '<w:pPr><w:keepNext/><w:ind w:left="720"/><w:jc w:val="both"/></w:pPr>',
    )
    expect(items).toMatchObject([{ kind: 'formatting' }])
    const clash = await combine(
      look('<w:jc w:val="left"/>'),
      look('<w:jc w:val="center"/>'),
      look('<w:jc w:val="both"/>'),
    )
    expect(clash.items).toMatchObject([{ formattingClash: true }])
    expect(clash.xml).toContain('<w:jc w:val="center"/>')
  })

  it('combines tables cell by cell, with rows added and removed', async () => {
    const table = (...rows: string[][]) =>
      `<w:tbl><w:tblPr/><w:tblGrid><w:gridCol/><w:gridCol/></w:tblGrid>${rows
        .map(
          (cells) =>
            `<w:tr>${cells.map((cell) => `<w:tc><w:tcPr/>${p(`|${cell}`)}</w:tc>`).join('')}</w:tr>`,
        )
        .join('')}</w:tbl>${p('|After the table.')}`
    const [one, two, three] = [
      ['Laptops for the office', 'Ten'],
      ['Chairs for the office', 'Four'],
      ['Desks for the warehouse', 'Two'],
    ]
    const { text, items } = await combine(
      table(one!, two!, three!),
      table(['Laptops for the office', 'Twelve'], two!, three!),
      table(['Laptops for the London office', 'Ten'], two!, [
        'Lamps for the reception',
        'Six',
      ]),
    )
    expect(text).toEqual([
      'Laptops for the London office',
      'Twelve',
      'Chairs for the office',
      'Four',
      'Lamps for the reception',
      'Six',
      'After the table.',
    ])
    expect(items.map(({ choice }) => choice)).not.toContain(null)
  })
})

describe('combining what a clause refers to', () => {
  const note = (id: number, text: string) =>
    `<w:footnote w:id="${id}">${p(`|${text}`)}</w:footnote>`
  const mark = (id: number) => `<w:r><w:footnoteReference w:id="${id}"/></w:r>`
  const first = '<w:footnote w:type="separator" w:id="0"><w:p/></w:footnote>'

  it('brings a new footnote over under a free number', async () => {
    const { bytes, xml } = await combine(
      await docx(base),
      await docx(
        base.replace(
          `${deliver}</w:t></w:r>`,
          `${deliver}</w:t></w:r>${mark(1)}`,
        ),
        { footnotes: `${first}${note(1, 'Ours.')}` },
      ),
      await docx(
        base.replace(
          `${secret}</w:t></w:r>`,
          `${secret}</w:t></w:r>${mark(1)}`,
        ),
        { footnotes: `${first}${note(1, 'Theirs.')}` },
      ),
    )
    expect(
      [...xml.matchAll(/footnoteReference w:id="(\d+)"/gu)].map(([, id]) => id),
    ).toEqual(['1', '2'])
    const notes = await partOf(bytes!, 'footnotes')
    expect(notes).toMatch(/w:id="1".*Ours\..*w:id="2".*Theirs\./su)
  })

  it('makes the footnotes part when there was none', async () => {
    const { bytes } = await combine(
      base,
      base,
      await docx(
        base.replace(
          `${secret}</w:t></w:r>`,
          `${secret}</w:t></w:r>${mark(4)}`,
        ),
        { footnotes: `${first}${note(4, 'Theirs.')}` },
      ),
    )
    const { model } = await parseDocx(bytes!)
    const story = model.stories.find(({ kind }) => kind === 'footnotes')
    expect(JSON.stringify(story)).toContain('Theirs.')
  })

  it('combines the footnotes themselves', async () => {
    const body = base.replace('</w:t></w:r>', `</w:t></w:r>${mark(1)}`)
    const make = (text: string, id = 1) =>
      docx(body.replace('Reference w:id="1"', `Reference w:id="${id}"`), {
        footnotes: `${first}${note(id, text)}`,
      })
    const text = 'See the Sale of Goods Act 1979, section 14.'
    const { bytes, items } = await combine(
      await make(text),
      await make(text.replace('See', 'Compare')),
      // Word may number the same note anew.
      await make(text.replace('14', '13'), 7),
    )
    expect(items).toMatchObject([{ place: 'footnote', bothChanged: true }])
    expect(await partOf(bytes!, 'footnotes')).toContain(
      'Compare the Sale of Goods Act 1979, section 13.',
    )
  })

  const comment = (id: number, text: string, author = 'Them') =>
    `<w:comment w:id="${id}" w:author="${author}" w:date="2026-01-0${id + 1}T00:00:00Z">${p(`|${text}`)}</w:comment>`
  const about = (xml: string, words: string, id: number) =>
    xml.replace(
      `${words}</w:t></w:r></w:p>`,
      `</w:t></w:r><w:commentRangeStart w:id="${id}"/>${run(words)}<w:commentRangeEnd w:id="${id}"/><w:r><w:commentReference w:id="${id}"/></w:r></w:p>`,
    )

  it('brings new comments over to where the words now are', async () => {
    const { model, commentsAdded, items } = await combine(
      base,
      await docx(
        about(base.replace('The seller', 'The supplier'), 'secret.', 0),
        {
          comments: comment(0, 'Ours', 'Us'),
        },
      ),
      await docx(about(base, 'the warehouse.', 0), {
        comments: comment(0, 'Which one?'),
      }),
    )
    expect(items).toEqual([])
    expect(commentsAdded).toBe(1)
    expect(model!.comments.map(({ body }) => body).sort()).toEqual([
      'Ours',
      'Which one?',
    ])
    const paragraph = model!.stories[0]!.paragraphs[1]!
    expect(
      model!.comments.find(({ body }) => body === 'Which one?')!.anchor,
    ).toMatchObject({
      paragraphId: paragraph.id,
      startOffset: 'The supplier must deliver the goods to '.length,
    })
  })

  it('does not bring back a comment the current version dealt with', async () => {
    const commented = await docx(about(base, 'the warehouse.', 0), {
      comments: comment(0, 'Which one?'),
    })
    const { model } = await combine(
      commented,
      base,
      await docx(about(base, 'the warehouse.', 0).replace('thirty', 'sixty'), {
        comments: comment(0, 'Which one?'),
      }),
    )
    expect(model!.comments).toEqual([])
  })

  it('asks before removing a clause someone has since commented on', async () => {
    const { items } = await combine(
      base,
      await docx(about(base, 'the warehouse.', 0), {
        comments: comment(0, 'Please keep this', 'Us'),
      }),
      ps(`1|${pay}`, `3|${secret}`, `4|${notices}`),
    )
    expect(items).toMatchObject([{ kind: 'removed', choice: null }])
  })

  const list = (abstract: number, id: number, format: string) => [
    `<w:abstractNum w:abstractNumId="${abstract}"><w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="${format}"/><w:lvlText w:val="%1."/></w:lvl></w:abstractNum>`,
    `<w:num w:numId="${id}"><w:abstractNumId w:val="${abstract}"/></w:num>`,
  ]
  const lists = (...made: string[][]) =>
    made.map(([abstract]) => abstract).join('') +
    made.map(([, instance]) => instance).join('')
  const item = (line: string, id: number) =>
    p(line).replace(
      '<w:r>',
      `<w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="${id}"/></w:numPr></w:pPr><w:r>`,
    )

  it('gives a list from the draft its own number', async () => {
    const decimal = list(0, 1, 'decimal')
    const { bytes, xml } = await combine(
      await docx(item(`1|${pay}`, 1), { numbering: lists(decimal) }),
      await docx(item(`1|${pay}`, 1) + item(`8|${notices}`, 2), {
        numbering: lists(decimal, list(1, 2, 'upperRoman')),
      }),
      await docx(item(`1|${pay}`, 1) + item(`9|${secret}`, 2), {
        numbering: lists(decimal, list(1, 2, 'lowerLetter')),
      }),
    )
    expect(
      [...xml.matchAll(/numId w:val="(\d+)"/gu)].map(([, id]) => id),
    ).toEqual(['1', '2', '3'])
    const { model } = await parseDocx(bytes!)
    expect(model.numbering.map(({ levels }) => levels?.[0]?.numFmt)).toEqual([
      'decimal',
      'upperRoman',
      'lowerLetter',
    ])
    expect(await partOf(bytes!, 'numbering')).toMatch(
      /^(?:(?!<w:num ).)*<w:abstractNum (?:(?!<w:num ).)*<w:num (?:(?!<w:abstractNum ).)*$/su,
    )
  })

  it('does not mistake a renumbered list for a change', async () => {
    const { items } = await combine(
      await docx(item(`1|${pay}`, 1), {
        numbering: lists(list(0, 1, 'decimal')),
      }),
      await docx(item(`1|${pay}`, 1), {
        numbering: lists(list(0, 1, 'decimal')),
      }),
      await docx(item(`1|${pay}`, 5), {
        numbering: lists(list(3, 5, 'decimal')),
      }),
    )
    expect(items).toEqual([])
  })

  it('brings over the styles and links that new text uses', async () => {
    const link = `<w:hyperlink r:id="rId5">${run('the policy')}</w:hyperlink>`
    const style = (id: string, on = '') =>
      `<w:style w:type="paragraph" w:styleId="${id}"><w:name w:val="${id}"/>${on}</w:style>`
    const { bytes, xml } = await combine(
      await docx(base, { styles: style('Normal') }),
      await docx(base, {
        styles: style('Normal'),
        links: { rId5: 'https://example.com/other' },
      }),
      await docx(
        `${base}<w:p><w:pPr><w:pStyle w:val="Quote2"/></w:pPr>${run('See ')}${link}</w:p>`,
        {
          styles:
            style('Normal') +
            style('QuoteBase') +
            style('Quote2', '<w:basedOn w:val="QuoteBase"/>'),
          links: { rId5: 'https://example.com/policy' },
        },
      ),
    )
    const { model } = await parseDocx(bytes!)
    expect(model.styles.map(({ styleId }) => styleId)).toEqual([
      'Normal',
      'QuoteBase',
      'Quote2',
    ])
    const id = /<w:hyperlink r:id="([^"]+)"/u.exec(xml)?.[1]
    expect(
      model.relationships.find(
        (found) =>
          found.id === id && found.sourcePartName === 'word/document.xml',
      )?.target,
    ).toBe('https://example.com/policy')
  })

  it('combines headers', async () => {
    const { model } = await combine(
      await docx(base, { header: p('|Draft of 1 May for review') }),
      await docx(base, { header: p('|Draft of 2 June for review') }),
      await docx(base, {
        header: p('|Draft of 1 May for the client to review'),
      }),
    )
    const header = model?.stories.find(({ kind }) => kind === 'header')
    expect(header?.paragraphs[0]?.runs.map(({ text }) => text).join('')).toBe(
      'Draft of 2 June for the client to review',
    )
  })

  it('keeps a contents list whole and does not call it changed', async () => {
    const contents = (page: string) =>
      p(
        `10|<w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText> TOC \\o </w:instrText></w:r><w:r><w:fldChar w:fldCharType="separate"/></w:r>${run(`Payment ${page}`)}`,
      ) +
      p(`11|${run('Delivery 2')}<w:r><w:fldChar w:fldCharType="end"/></w:r>`)
    const { items, text } = await combine(
      contents('1') + base,
      contents('3') + base,
      contents('4') + base.replace('thirty', 'sixty'),
    )
    expect(items).toHaveLength(1)
    expect(text[0]).toContain('Payment 3')
  })
})

describe('combining a clause Word moved with its notes and comments', () => {
  const who = 'w:author="Dana" w:date="2026-01-01T00:00:00Z"'
  const [start, end] = ['The buyer must pay the price ', ' of the invoice.']
  const days = 'within thirty days'
  type Clause = {
    id?: string
    words?: string
    /** The numbers of the comments and the footnote on it. */
    comments?: number[]
    note?: number
  }
  const clause = (
    { id = '1', words = days, comments = [], note }: Clause,
    move?: 'moveFrom' | 'moveTo' | 'del',
  ) => {
    const t = (text: string) =>
      move === 'del'
        ? `<w:r><w:delText xml:space="preserve">${text}</w:delText></w:r>`
        : run(text)
    const said = [
      t(start),
      ...comments.map((it) => `<w:commentRangeStart w:id="${String(it)}"/>`),
      t(words),
      ...comments.map(
        (it) =>
          `<w:commentRangeEnd w:id="${String(it)}"/><w:r><w:commentReference w:id="${String(it)}"/></w:r>`,
      ),
      ...(note === undefined
        ? []
        : [`<w:r><w:footnoteReference w:id="${String(note)}"/></w:r>`]),
      t(end),
    ].join('')
    const mark = move
      ? `<w:pPr><w:rPr><w:${move} w:id="8${id}" ${who}/></w:rPr></w:pPr>`
      : ''
    const words_ = move
      ? `<w:${move} w:id="9${id}" ${who}>${said}</w:${move}>`
      : said
    return `<w:p w14:paraId="${id.padStart(8, '0')}">${mark}${words_}</w:p>`
  }
  const [two, three, four] = [`2|${deliver}`, `3|${secret}`, `4|${notices}`]
  const still = (it: Clause = {}) => clause(it) + ps(two, three, four)
  const moved = (from: Clause = {}, to: Clause = {}) =>
    clause(from, 'moveFrom') +
    ps(two, three) +
    clause({ id: '9', ...to }, 'moveTo') +
    ps(four)
  const movedLess = (from: Clause = {}, to: Clause = {}) =>
    clause(from, 'moveFrom') +
    ps(two) +
    clause({ id: '7', ...to }, 'moveTo') +
    ps(three, four)
  const saysOf = (words: string) => `${start}${words}${end}`

  /** What Word shows after accepting or rejecting every change. */
  const after = (xml: string, keep: 'ins' | 'del') => {
    const drop = keep === 'ins' ? 'del' : 'ins'
    const lines: string[] = []
    let open = ''
    for (const [line] of xml.matchAll(/<w:p[ >].*?<\/w:p>/gsu)) {
      const joins = new RegExp(`<w:rPr><w:${drop} [^>]*/>`, 'u').test(
        /<w:pPr>.*?<\/w:pPr>/su.exec(line)?.[0] ?? '',
      )
      open += line
        .replace(/<w:pPr>.*?<\/w:pPr>/su, '')
        .replace(new RegExp(`<w:${drop} .*?</w:${drop}>`, 'gsu'), '')
        .replace(/<w:commentReference w:id="(\d+)"\/>/gu, '<w:t>{c$1}</w:t>')
        .replace(/<w:footnoteReference w:id="(\d+)"\/>/gu, '<w:t>{f$1}</w:t>')
        .replace(/<w:(?:t|delText)(?: [^>]*)?>([^<]*)<[^>]*>/gu, '$1')
        .replace(/<[^>]*>/gu, '')
      if (joins) continue
      lines.push(open)
      open = ''
    }
    if (open) lines.push(open)
    return lines
  }
  const comment = (id: number, text: string, author = 'Them') =>
    `<w:comment w:id="${String(id)}" w:author="${author}" w:date="2026-01-01T00:00:00Z">${p(`|${text}`)}</w:comment>`
  const theNote = (id: number, wrap?: 'ins' | 'del') => {
    const text = ' See the Act.'
    const said =
      wrap === 'del'
        ? `<w:r><w:delText xml:space="preserve">${text}</w:delText></w:r>`
        : run(text)
    return wrap
      ? `<w:footnote w:id="${String(id)}"><w:p><w:pPr><w:rPr><w:${wrap} w:id="${String(id)}0" ${who}/></w:rPr></w:pPr><w:${wrap} w:id="${String(id)}1" ${who}>${said}</w:${wrap}></w:p></w:footnote>`
      : `<w:footnote w:id="${String(id)}"><w:p>${said}</w:p></w:footnote>`
  }

  it('leaves the next clause alone when a move is undone', async () => {
    const edited = still({ words: 'within sixty days' })
    const { items } = await combine(still(), moved(), edited)
    expect(items).toMatchObject([{ choice: null, undoesMove: true }])
    const { xml } = await combine(still(), moved(), edited, {
      [items[0]!.id]: 'draft',
    })
    const expected = [saysOf('within sixty days'), deliver, secret, notices]
    expect(after(xml, 'ins')).toEqual(expected)
    expect(after(xml, 'del')).toEqual(expected)
  })

  it('undoes a tracked deletion when the draft kept the clause', async () => {
    const edited = still({ words: 'within sixty days' })
    const deleted = clause({}, 'del') + ps(two, three, four)
    const { items } = await combine(still(), deleted, edited)
    expect(items).toMatchObject([{ choice: null }])
    const { xml } = await combine(still(), deleted, edited, {
      [items[0]!.id]: 'draft',
    })
    expect(after(xml, 'ins')[0]).toBe(saysOf('within sixty days'))
    expect(after(xml, 'ins')).toHaveLength(4)
  })

  it('asks when both moved it to different places', async () => {
    const asked = await combine(still(), movedLess(), moved())
    expect(asked.items).toMatchObject([
      { kind: 'moved', choice: null, bothChanged: true, undoesMove: false },
    ])
    for (const [choice, place] of [
      ['current', 1],
      ['draft', 2],
    ] as const) {
      const { xml } = await combine(still(), movedLess(), moved(), {
        [asked.items[0]!.id]: choice,
      })
      expect(after(xml, 'ins').indexOf(saysOf(days))).toBe(place)
      expect(after(xml, 'ins')).toHaveLength(4)
      expect(after(xml, 'del')).toEqual([
        saysOf(days),
        deliver,
        secret,
        notices,
      ])
    }
  })

  it('does not ask when both moved it to the same place', async () => {
    const theirs = moved().replaceAll('Dana', 'Sam')
    const { items, xml } = await combine(still(), moved(), theirs)
    expect(items).toEqual([])
    expect(after(xml, 'ins')).toEqual([deliver, secret, saysOf(days), notices])
  })

  it('keeps a comment in both places, as Word does', async () => {
    const from = await docx(still({ comments: [3] }), {
      comments: comment(3, 'Which?'),
    })
    const theirs = await docx(moved({ comments: [7] }, { comments: [3] }), {
      comments: comment(3, 'Which?') + comment(7, 'Which?'),
    })
    const taken = await combine(from, from, theirs)
    expect(taken.items).toMatchObject([{ kind: 'moved', choice: 'draft' }])
    expect(taken.commentsAdded).toBe(0)
    expect(after(taken.xml, 'ins')[2]).toMatch(/days\{c\d+\} of/u)
    expect(after(taken.xml, 'del')[0]).toMatch(/days\{c\d+\} of/u)
    expect(taken.model!.comments.map(({ body }) => body)).toEqual([
      'Which?',
      'Which?',
    ])
    const left = await combine(from, from, theirs, {
      [taken.items[0]!.id]: 'current',
    })
    expect(left.model!.comments).toHaveLength(1)
    expect(after(left.xml, 'ins')[0]).toMatch(/days\{c3\} of/u)

    const edited = await docx(
      still({ comments: [3], words: 'within sixty days' }),
      { comments: comment(3, 'Which?') },
    )
    const asked = await combine(from, theirs, edited)
    const undone = await combine(from, theirs, edited, {
      [asked.items[0]!.id]: 'draft',
    })
    expect(after(undone.xml, 'ins')[0]).toMatch(/sixty days\{c\d\} of/u)
    expect(after(undone.xml, 'ins')).toHaveLength(4)
  })

  it('asks before a move loses a new comment', async () => {
    const ours = await docx(still({ comments: [1] }), {
      comments: comment(1, 'Email?', 'Us'),
    })
    const { items } = await combine(still(), ours, moved())
    expect(items).toMatchObject([
      { kind: 'moved', choice: null, losesComment: true },
    ])
  })

  it('puts a new comment where the clause is now', async () => {
    const theirs = await docx(still({ comments: [1] }), {
      comments: comment(1, 'Hours or days?'),
    })
    const { items, xml, commentsAdded } = await combine(
      still(),
      moved(),
      theirs,
    )
    expect(items).toEqual([])
    expect(commentsAdded).toBe(1)
    expect(after(xml, 'ins')[2]).toMatch(/days\{c\d+\} of/u)
    // Turning down a move does not turn down the comment on it.
    const commented = await docx(moved({}, { comments: [1] }), {
      comments: comment(1, 'Hours or days?'),
    })
    const asked = await combine(still(), still(), commented)
    const left = await combine(still(), still(), commented, {
      [asked.items[0]!.id]: 'current',
    })
    expect(after(left.xml, 'ins')[0]).toMatch(/days\{c\d+\} of/u)
  })

  it('moves a footnote with its clause, and lists nothing else', async () => {
    const from = await docx(still({ note: 1 }), { footnotes: theNote(1) })
    const theirs = await docx(moved({ note: 1 }, { note: 2 }), {
      footnotes: theNote(1, 'del') + theNote(2, 'ins'),
    })
    const { items, xml, bytes } = await combine(from, from, theirs)
    expect(items).toMatchObject([{ kind: 'moved', choice: 'draft' }])
    expect(items).toHaveLength(1)
    const notes = await partOf(bytes!, 'footnotes')
    const noteIn = (line: string) => {
      const id = /\{f(\d+)\}/u.exec(line)?.[1]
      return new RegExp(`<w:footnote w:id="${id!}".*?</w:footnote>`, 'su').exec(
        notes,
      )?.[0]
    }
    expect(noteIn(after(xml, 'ins')[2]!)).toContain('See the Act.')
    expect(noteIn(after(xml, 'del')[0]!)).toContain('See the Act.')
    expect(noteIn(after(xml, 'del')[0]!)).not.toContain('<w:ins ')

    const edited = await docx(still({ note: 1, words: 'within sixty days' }), {
      footnotes: theNote(1),
    })
    const asked = await combine(from, theirs, edited)
    expect(asked.items).toHaveLength(1)
    const undone = await combine(from, theirs, edited, {
      [asked.items[0]!.id]: 'draft',
    })
    const line = after(undone.xml, 'ins')[0]!
    const id = /\{f(\d+)\}/u.exec(line)![1]!
    const kept = new RegExp(
      `<w:footnote w:id="${id}".*?</w:footnote>`,
      'su',
    ).exec(await partOf(undone.bytes!, 'footnotes'))?.[0]
    expect(kept).toContain('See the Act.')
    expect(kept).not.toMatch(/<w:(?:ins|del) /u)
  })
})
