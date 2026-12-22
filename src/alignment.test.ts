import { describe, expect, it } from 'bun:test'

import { alignParagraphs } from './alignment'

const read = (lines: string[]) =>
  lines.map((line) => {
    const [text = '', id] = line.split('|').reverse()
    return { text, formatSignature: '', ...(id ? { sourceId: id } : {}) }
  })
const pairs = (from: string[], to: string[]) =>
  alignParagraphs(read(from), read(to))
    .matches.map(({ fromIndex, toIndex }) => [fromIndex, toIndex])
    .sort(([a = 0], [b = 0]) => a - b)

describe('pairing the paragraphs of two versions', () => {
  it('pairs blank lines without ids by what they come after', () => {
    expect(
      pairs(['One', '', '', 'Two', ''], ['One', '', 'New', '', 'Two', '']),
    ).toEqual([
      [0, 0],
      [1, 1],
      [3, 4],
      [4, 5],
    ])
  })

  it('does not pair repeated wording by its order', () => {
    expect(pairs(['Reserved', 'Reserved'], ['Reserved', 'Reserved'])).toEqual(
      [],
    )
  })

  it('gives a joined paragraph to the one most of it came from', () => {
    const long = 'The buyer must pay the price within thirty days'
    expect(
      pairs([`1|${long}`, '2|of delivery.'], [`2|${long} of delivery.`]),
    ).toEqual([[0, 0]])
  })
})
