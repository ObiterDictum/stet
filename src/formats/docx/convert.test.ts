import { describe, expect, it } from 'bun:test'

import {
  applyDocumentEdits,
  createSyntheticDocx,
  parseDocx,
  serialiseDocx,
} from '@scribo/ooxml'

import { DocumentFormatError } from '../../model'
import { toTrackedDocument } from './convert'
import { docxFormat } from './format'

const AUTHOR = 'A. Smith'
const FIXED_DATE = '2026-01-15T10:00:00.000Z'

describe('toTrackedDocument', () => {
  it('maps ids, text, styles, revisions, and parts', async () => {
    const base = await parseDocx(
      await createSyntheticDocx([
        { text: 'Clause one remains.', paraId: 'AAAAAAAA' },
        { text: 'Untouched paragraph.', paraId: 'BBBBBBBB' },
      ]),
    )
    const baseParagraph = base.model.stories.find(
      (story) => story.kind === 'document',
    )?.paragraphs[0]
    const baseRun = baseParagraph?.runs[0]
    if (!baseRun) throw new Error('Source run is missing.')

    applyDocumentEdits(
      base,
      [
        {
          type: 'replace_run_text',
          runId: baseRun.id,
          text: 'Clause one persists.',
        },
      ],
      { author: AUTHOR, date: FIXED_DATE },
    )
    const tracked = await parseDocx(await serialiseDocx(base))
    const wireStory = tracked.model.stories.find(
      (story) => story.kind === 'document',
    )
    const wireParagraph = wireStory?.paragraphs.find(
      (paragraph) => paragraph.sourceParaId === 'AAAAAAAA',
    )
    const wireRun = wireParagraph?.runs[0]
    if (!wireStory || !wireParagraph || !wireRun) {
      throw new Error('Tracked paragraph is missing.')
    }
    wireParagraph.styleId = 'Heading1'
    wireRun.styleId = 'Emphasis'

    const neutral = toTrackedDocument(tracked)
    expect(neutral.stories.map((story) => story.id)).toEqual(
      tracked.model.stories.map((story) => story.partName),
    )
    const neutralStory = neutral.stories.find(
      (story) => story.id === 'word/document.xml',
    )
    expect(neutralStory?.kind).toBe('document')
    const neutralParagraph = neutralStory?.paragraphs.find(
      (paragraph) => paragraph.sourceId === 'AAAAAAAA',
    )
    expect(neutralParagraph?.id).toBe(wireParagraph.id)
    expect(neutralParagraph?.style).toBe('Heading1')
    expect(neutralParagraph?.text).toBe(
      wireParagraph.runs.map((run) => run.text).join(''),
    )
    const untouched = neutralStory?.paragraphs.find(
      (paragraph) => paragraph.sourceId === 'BBBBBBBB',
    )
    expect(untouched?.text).toBe('Untouched paragraph.')
    expect(untouched?.style).toBeUndefined()
    expect(neutralParagraph?.formatSignature).toBe(
      JSON.stringify([
        'Heading1',
        wireParagraph.preservedXmlFragments,
        wireParagraph.runs.map((run) =>
          JSON.stringify([
            run.styleId ?? null,
            run.hyperlinkTarget ?? null,
            run.preservedXmlFragments,
          ]),
        ),
      ]),
    )

    expect(neutral.changes).toHaveLength(tracked.model.changes.length)
    const wireChange = tracked.model.changes[0]
    if (!wireChange) throw new Error('Tracked change is missing.')
    const neutralChange = neutral.changes[0]
    expect(neutralChange).toMatchObject({
      id: wireChange.id,
      kind: wireChange.kind,
      sourceElement: wireChange.elementName,
      ...(wireChange.ooxmlId === undefined
        ? {}
        : { sourceId: wireChange.ooxmlId }),
      author: AUTHOR,
      date: FIXED_DATE,
      storyId: 'word/document.xml',
      text: wireChange.text,
    })
    expect(neutralChange?.paragraphId).toBe(wireChange.paragraphId)
    expect(neutral.changes.map((change) => change.kind).sort()).toEqual([
      'delete',
      'insert',
    ])

    expect(neutral.parts.map((part) => part.name)).toEqual([
      'styles',
      'numbering',
      'relationships',
      'comments',
      'markings',
      'preservedXmlFragments',
    ])
    const stylesSignature = neutral.parts.find(
      (part) => part.name === 'styles',
    )?.signature
    const numberingSignature = neutral.parts.find(
      (part) => part.name === 'numbering',
    )?.signature
    expect(typeof stylesSignature).toBe('string')

    tracked.model.styles.push({
      styleId: 'CustomStyle',
      sourceFragment: '<w:style w:styleId="CustomStyle"/>',
    })
    const updated = toTrackedDocument(tracked)
    expect(
      updated.parts.find((part) => part.name === 'styles')?.signature,
    ).not.toBe(stylesSignature)
    expect(
      updated.parts.find((part) => part.name === 'numbering')?.signature,
    ).toBe(numberingSignature)
  })

  it('maps docx reading failures to DocumentFormatError', async () => {
    await expect(
      docxFormat.read(new TextEncoder().encode('not a docx package')),
    ).rejects.toBeInstanceOf(DocumentFormatError)
  })
})
