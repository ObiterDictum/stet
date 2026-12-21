import { describe, expect, it } from 'bun:test'

import { createInMemoryDocumentPersistenceAdapter } from '@scribo/core'

import { DocumentFormatError } from '../../model'
import { createHistoryTracker } from '../../tracker'
import { markdownFormat, parseMarkdown } from './index'

const encoder = new TextEncoder()

function paragraphsOf(source: string) {
  return parseMarkdown(source).stories[0]?.paragraphs ?? []
}

describe('markdown converter', () => {
  it('parses ATX headings and strips the markers', () => {
    const paragraphs = paragraphsOf(
      '# Title\n\n### Subheading\n\n###### Deep heading\n\nBody text.',
    )
    expect(
      paragraphs.map((paragraph) => ({
        text: paragraph.text,
        style: paragraph.style,
      })),
    ).toEqual([
      { text: 'Title', style: 'heading1' },
      { text: 'Subheading', style: 'heading3' },
      { text: 'Deep heading', style: 'heading6' },
      { text: 'Body text.', style: undefined },
    ])
    expect(paragraphs[0]?.id).toBeUndefined()
    expect(paragraphs[0]?.sourceId).toBeUndefined()
    expect(paragraphs[0]?.formatSignature).not.toBe(
      paragraphs[1]?.formatSignature,
    )
    expect(paragraphs[3]?.formatSignature).not.toBe(
      paragraphs[0]?.formatSignature,
    )
  })

  it('parses bullet and numbered list items as styled paragraphs', () => {
    const paragraphs = paragraphsOf(
      '- First item\n* Second item\n+ Third item\n1. Fourth item\n2. Fifth item',
    )
    expect(
      paragraphs.map((paragraph) => ({
        text: paragraph.text,
        style: paragraph.style,
      })),
    ).toEqual([
      { text: 'First item', style: 'list' },
      { text: 'Second item', style: 'list' },
      { text: 'Third item', style: 'list' },
      { text: 'Fourth item', style: 'list' },
      { text: 'Fifth item', style: 'list' },
    ])
  })

  it('parses fenced code blocks as one styled paragraph including blank lines', () => {
    const paragraphs = paragraphsOf(
      'Intro.\n\n```ts\nconst a = 1\n\nconst b = 2\n```\n\n~~~\nplain\n~~~\n\nAfter.',
    )
    expect(
      paragraphs.map((paragraph) => ({
        text: paragraph.text,
        style: paragraph.style,
      })),
    ).toEqual([
      { text: 'Intro.', style: undefined },
      { text: 'const a = 1\n\nconst b = 2', style: 'code' },
      { text: 'plain', style: 'code' },
      { text: 'After.', style: undefined },
    ])
  })

  it('normalises CRLF and CR line endings', () => {
    const paragraphs = paragraphsOf(
      '# Title\r\n\r\nFirst line.\r\nSecond line.\r\n\r\n- Item\r',
    )
    expect(
      paragraphs.map((paragraph) => ({
        text: paragraph.text,
        style: paragraph.style,
      })),
    ).toEqual([
      { text: 'Title', style: 'heading1' },
      { text: 'First line.\nSecond line.', style: undefined },
      { text: 'Item', style: 'list' },
    ])
  })

  it('returns an empty body story for empty or whitespace-only input', () => {
    expect(parseMarkdown('')).toEqual({
      stories: [
        {
          id: 'body',
          kind: 'document',
          paragraphs: [],
          tables: [],
        },
      ],
      changes: [],
      parts: [],
    })
    expect(parseMarkdown(' \n\n\t\n').stories[0]?.paragraphs).toEqual([])
  })

  it('decodes UTF-8 bytes and refuses invalid UTF-8 with DocumentFormatError', async () => {
    const document = await markdownFormat.read(
      encoder.encode('# Heading\n\nParagraph.'),
    )
    expect(
      document.stories[0]?.paragraphs.map((paragraph) => paragraph.text),
    ).toEqual(['Heading', 'Paragraph.'])
    await expect(
      markdownFormat.read(new Uint8Array([0xff, 0xfe])),
    ).rejects.toBeInstanceOf(DocumentFormatError)
  })
})

describe('markdown history tracking', () => {
  it('compares three versions and attributes blame by author', async () => {
    let tick = 0
    const times = [
      '2026-01-01T10:00:00.000Z',
      '2026-01-02T10:00:00.000Z',
      '2026-01-03T10:00:00.000Z',
    ]
    const adapter = createInMemoryDocumentPersistenceAdapter({
      now: () =>
        times[Math.min(tick++, times.length - 1)] ?? '2026-01-01T10:00:00.000Z',
    })
    const tracker = createHistoryTracker(adapter, { format: markdownFormat })
    const documentId = 'doc-markdown'

    const v1 = await tracker.saveVersion({
      documentId,
      baseVersionId: null,
      bytes: encoder.encode(
        'Alpha beta gamma.\n\nSunset clause.\n\nStable paragraph.\n',
      ),
      reason: 'Initial draft',
      authorId: 'user-a',
      authorName: 'A. Smith',
    })
    const v2 = await tracker.saveVersion({
      documentId,
      baseVersionId: v1.versionId,
      bytes: encoder.encode('Alpha beta delta.\n\nStable paragraph.\n'),
      reason: 'Edit and remove',
      authorId: 'user-b',
      authorName: 'B. Jones',
    })
    const v3 = await tracker.saveVersion({
      documentId,
      baseVersionId: v2.versionId,
      bytes: encoder.encode(
        'Alpha beta delta.\n\nStable paragraph.\n\nNew clause.\n',
      ),
      reason: 'Add paragraph',
      authorId: 'user-c',
      authorName: 'C. Counsel',
    })

    const comparison = await tracker.compareVersions(
      documentId,
      v1.versionId,
      v3.versionId,
    )
    expect(comparison.summary).toMatchObject({
      totalParagraphs: 4,
      unchanged: 1,
      added: 1,
      removed: 1,
      modified: 1,
      reformatted: 0,
    })
    expect(comparison.summary.tables).toEqual({
      total: 0,
      unchanged: 0,
      added: 0,
      removed: 0,
      modified: 0,
    })
    expect(comparison.refusals).toEqual([])

    const modified = comparison.paragraphs.find(
      (paragraph) => paragraph.kind === 'modified',
    )
    expect(modified).toMatchObject({
      storyPartName: 'body',
      fromText: 'Alpha beta gamma.',
      toText: 'Alpha beta delta.',
      alignment: 'similarity',
      formatChanged: false,
    })
    const unchanged = comparison.paragraphs.find(
      (paragraph) => paragraph.kind === 'unchanged',
    )
    expect(unchanged).toMatchObject({
      text: 'Stable paragraph.',
      alignment: 'text',
    })
    const removed = comparison.paragraphs.find(
      (paragraph) => paragraph.kind === 'removed',
    )
    expect(removed).toMatchObject({
      text: 'Sunset clause.',
      alignment: 'none',
    })
    const added = comparison.paragraphs.find(
      (paragraph) => paragraph.kind === 'added',
    )
    expect(added).toMatchObject({ text: 'New clause.', alignment: 'none' })

    const blame = await tracker.blameVersion(documentId, v3.versionId)
    expect(blame.refusals).toEqual([])
    expect(blame.paragraphs).toHaveLength(3)
    const blamed = (text: string) =>
      blame.paragraphs.find((paragraph) => paragraph.text === text)
    expect(blamed('Alpha beta delta.')).toMatchObject({
      resolved: true,
      changeSource: 'version_save',
      versionId: v2.versionId,
      author: 'B. Jones',
      authorId: 'user-b',
    })
    expect(blamed('Stable paragraph.')).toMatchObject({
      resolved: true,
      changeSource: 'initial_version',
      versionId: v1.versionId,
      author: 'A. Smith',
      authorId: 'user-a',
    })
    expect(blamed('New clause.')).toMatchObject({
      resolved: true,
      changeSource: 'version_save',
      versionId: v3.versionId,
      author: 'C. Counsel',
      authorId: 'user-c',
    })
  })
})
