import { describe, expect, it } from 'bun:test'
import {
  applyDocumentEdits,
  parseDocx,
  serialiseDocx,
  type OoxmlDocument,
} from '@scribo/ooxml'

import { buildConformanceCorpusFixture } from '../../ooxml/conformance/corpus-builder'
import { conformanceCorpusManifest } from '../../ooxml/conformance/corpus-manifest'
import { alignDrafts } from './combine-drafts'
import { docxFormat } from './formats/docx/format'

const wordsOf = ({ model }: OoxmlDocument) =>
  model.stories
    .filter(({ kind }) => kind !== 'comments')
    .map(({ partName, paragraphs }) => [
      partName,
      ...paragraphs.map(({ runs }) => runs.map(({ text }) => text).join('')),
    ])

/** Puts a word in every other paragraph that can be edited. */
async function edited(bytes: Uint8Array, start: number, word: string) {
  const document = await parseDocx(bytes)
  const story = document.model.stories.find(({ kind }) => kind === 'document')!
  let count = 0
  for (const [index, { runs }] of story.paragraphs.entries()) {
    const run = runs.find(({ text }) => text.trim().split(' ').length > 3)
    if (index % 2 !== start || !run) continue
    const text = run.text.replace(/ (\S+)(\s*)$/u, ` ${word} $1$2`)
    try {
      applyDocumentEdits(document, [
        { type: 'replace_run_text', runId: run.id, text },
      ])
      count += 1
    } catch {
      // Not every paragraph in the corpus can be edited.
    }
  }
  return { bytes: await serialiseDocx(document), count }
}

const combine = async (
  base: Uint8Array,
  current: Uint8Array,
  draft: Uint8Array,
) => {
  const { items, bytes } = await docxFormat.combine!({
    base,
    current,
    draft,
    choices: {},
    align: alignDrafts,
  })
  return { items, words: wordsOf(await parseDocx(bytes!)) }
}

describe('combining the documents of the corpus', () => {
  for (const { id } of conformanceCorpusManifest) {
    it(id, async () => {
      const base = await buildConformanceCorpusFixture(id)
      const [ours, theirs] = await Promise.all([
        edited(base, 0, 'OURS'),
        edited(base, 1, 'THEIRS'),
      ])
      const same = await combine(base, base, base)
      expect(same.items).toEqual([])
      expect(same.words).toEqual(wordsOf(await parseDocx(base)))
      expect((await combine(base, base, theirs.bytes)).words).toEqual(
        wordsOf(await parseDocx(theirs.bytes)),
      )

      const { words } = await combine(base, ours.bytes, theirs.bytes)
      const found = (word: string) =>
        JSON.stringify(words).split(` ${word} `).length - 1
      expect(found('OURS')).toBe(ours.count)
      expect(found('THEIRS')).toBe(theirs.count)
      expect((await combine(base, theirs.bytes, ours.bytes)).words).toEqual(
        words,
      )
    })
  }
})
