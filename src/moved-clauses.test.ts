import { describe, expect, it } from 'bun:test'
import {
  createBlankDocx,
  createSyntheticDocx,
  parseDocx,
  serialiseDocx,
} from '@scribo/ooxml'

import { compareDocuments } from './compare'
import { toTrackedDocument } from './formats/docx/convert'
import type { TrackedDocument } from './model'

/** One paragraph a line: `id|text`, or `id|4.2|text` with its number. */
function read(lines: string[]): TrackedDocument {
  return {
    stories: [
      {
        id: 'body',
        kind: 'document',
        tables: [],
        paragraphs: lines.map((line) => {
          const [text = '', ...before] = line.split('|').reverse()
          const id = before.at(-1)
          const label = before.length > 1 ? before[0] : undefined
          return {
            text,
            formatSignature: '',
            ...(id ? { id, sourceId: id } : {}),
            ...(label === undefined ? {} : { label }),
          }
        }),
      },
    ],
    changes: [],
    parts: [],
  }
}

function compare(from: string[], to: string[]) {
  const { paragraphs, summary, equal } = compareDocuments(read(from), read(to))
  return {
    summary,
    equal,
    listed: paragraphs.map(({ kind, text }) => `${kind} ${text}`),
    moved: paragraphs.flatMap(({ moved, text }) => (moved ? [text] : [])),
    renumbered: paragraphs.flatMap(({ renumbered, fromNumber, toNumber }) =>
      renumbered ? [`${fromNumber} to ${toNumber}`] : [],
    ),
  }
}

const pay = 'The buyer must pay the price within thirty days.'
const deliver = 'The seller must deliver the goods to the warehouse.'
const secret = 'Each party must keep the terms secret.'
const notices = 'Notices go by post.'

describe('moved clauses', () => {
  it('are found, and only the one that moved', () => {
    const { moved, equal, summary } = compare(
      [`1|${pay}`, `2|${deliver}`, `3|${secret}`, `4|${notices}`],
      [`2|${deliver}`, `3|${secret}`, `4|${notices}`, `9|${pay}`],
    )
    expect(moved).toEqual([pay])
    expect(equal).toBe(false)
    expect(summary).toMatchObject({ moved: 1, added: 0, removed: 0 })
  })

  it('are the ones without their old id when two change places', () => {
    const from = [`1|${pay}`, `2|${deliver}`]
    expect(compare(from, [`2|${deliver}`, `9|${pay}`]).moved).toEqual([pay])
    expect(compare(from, [`9|${deliver}`, `1|${pay}`]).moved).toEqual([deliver])
  })

  it('are found when they were reworded too', () => {
    const sixty = pay.replace('thirty', 'sixty')
    const { moved, summary } = compare(
      [`1|${pay}`, `2|${deliver}`, `3|${secret}`],
      [`2|${deliver}`, `3|${secret}`, `9|${sixty}`],
    )
    expect(moved).toEqual([sixty])
    expect(summary).toMatchObject({ modified: 1, added: 0, removed: 0 })
  })

  it('are not guessed between two that are as close', () => {
    const { moved, summary } = compare(
      [`1|${pay}`, `2|${deliver}`, `3|${secret}`],
      [
        `2|${deliver}`,
        `8|${pay.replace('thirty', 'sixty')}`,
        `3|${secret}`,
        `9|${pay.replace('thirty', 'ninety')}`,
      ],
    )
    expect(moved).toEqual([])
    expect(summary).toMatchObject({ added: 2, removed: 1 })
  })

  it('do not include what an addition pushed down, or blank lines', () => {
    const { moved } = compare(
      [`1|${pay}`, '2|', `3|${deliver}`, '4|', `5|${secret}`],
      [`7|${notices}`, `1|${pay}`, '4|', `3|${deliver}`, '2|', `5|${secret}`],
    )
    expect(moved).toEqual([])
  })

  it('leave removed clauses listed where they were', () => {
    const { listed } = compare(
      [`1|${pay}`, `2|${deliver}`, `3|${notices}`, `4|${secret}`],
      [`9|${secret}`, `1|${pay}`, `2|${deliver}`],
    )
    expect(listed).toEqual([
      `unchanged ${secret}`,
      `unchanged ${pay}`,
      `unchanged ${deliver}`,
      `removed ${notices}`,
    ])
  })
})

describe('renumbered clauses', () => {
  it('are told apart from changed ones', () => {
    const { renumbered, summary, equal } = compare(
      [`1|1.|${pay}`, `2|2.|${deliver}`],
      [`1|1.|${pay}`, `3|2.|${secret}`, `2|3.|${deliver}`],
    )
    expect(renumbered).toEqual(['2. to 3.'])
    expect(summary).toMatchObject({ added: 1, modified: 0, renumbered: 1 })
    expect(equal).toBe(false)
  })

  it('are found when the number was typed', () => {
    const { renumbered } = compare(
      [`1|2. ${deliver}`, `2|(a) ${pay}`],
      [`1|3. ${deliver}`, `2|(b) ${pay}`],
    )
    expect(renumbered).toEqual(['2. to 3.', '(a) to (b)'])
  })

  it('do not include amounts at the start of a sentence', () => {
    for (const [from, to] of [
      ['30 days after delivery, payment is due.', '60 days'],
      ['1.5 million pounds is payable.', '2.5 million'],
    ] as const) {
      const words = from.split(' ').slice(0, 2).join(' ')
      expect(
        compare([`1|${from}`], [`1|${from.replace(words, to)}`]).renumbered,
      ).toEqual([])
    }
  })

  it('have the numbers Word gives them', async () => {
    const levels = (id: string) =>
      `<w:numPr><w:ilvl w:val="0"/><w:numId w:val="${id}"/></w:numPr>`
    const blank = await parseDocx(await createBlankDocx())
    const numId = blank.model.numbering.find(({ levels: all }) =>
      all?.some(({ ilvl, numFmt }) => ilvl === 0 && numFmt === 'decimal'),
    )?.numberingId
    expect(numId).toBeDefined()
    const part = blank.sourceParts.get('word/document.xml')!
    const source = part.overlay!.source
    const body = [deliver, pay]
      .map(
        (text) =>
          `<w:p><w:pPr>${levels(numId!)}</w:pPr><w:r><w:t>${text}</w:t></w:r></w:p>`,
      )
      .join('')
    const at = source.indexOf('<w:p ')
    part.overlay!.replacements.set('clauses', {
      start: at,
      end: at,
      value: body,
    })
    part.dirty = true
    const read = await parseDocx(await serialiseDocx(blank))
    const { stories } = toTrackedDocument(read)
    expect(stories[0]!.paragraphs.map(({ label }) => label)).toEqual([
      '1.',
      '2.',
      undefined,
    ])
    const plain = toTrackedDocument(
      await parseDocx(await createSyntheticDocx([pay])),
    )
    expect(plain.stories[0]!.paragraphs[0]).not.toHaveProperty('label')
  })
})
