import { describe, expect, it } from 'bun:test'

import { documentVersionLineageSchema } from '@scribo/contracts'

import {
  documentVersionMetaSchema,
  trackerRefusalCodeSchema,
  trackerRefusalSchema,
  versionAnchorSchema,
  versionEvidenceKindSchema,
  versionEvidenceLinkSchema,
  versionHashSchema,
  versionLocatorSchema,
} from './schema'

const HASH = '2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824'

describe('document tracker contracts', () => {
  it('accepts only lowercase hex SHA-256 version hashes', () => {
    expect(versionHashSchema.parse(HASH)).toBe(HASH)
    expect(versionHashSchema.safeParse(HASH.toUpperCase()).success).toBe(false)
    expect(versionHashSchema.safeParse(HASH.slice(1)).success).toBe(false)
    expect(versionHashSchema.safeParse(`${HASH}0`).success).toBe(false)
    expect(versionHashSchema.safeParse('z'.repeat(64)).success).toBe(false)
  })

  it('parses a locator and rejects a backwards range', () => {
    const locator = {
      storyPartName: '/word/document.xml',
      paragraphId: 'para_1',
      sentenceIndex: 2,
      startOffset: 4,
      endOffset: 9,
    }
    expect(versionLocatorSchema.parse(locator)).toEqual(locator)
    expect(versionLocatorSchema.parse({})).toEqual({})
    expect(
      versionLocatorSchema.safeParse({ startOffset: 9, endOffset: 4 }).success,
    ).toBe(false)
    expect(versionLocatorSchema.safeParse({ sentenceIndex: -1 }).success).toBe(
      false,
    )
    expect(versionLocatorSchema.safeParse({ startOffset: 1.5 }).success).toBe(
      false,
    )
  })

  it('parses anchors with an optional locator', () => {
    const anchor = {
      documentId: 'doc_1',
      versionId: 'ver_1',
      contentHash: HASH,
    }
    expect(versionAnchorSchema.parse(anchor)).toEqual(anchor)
    expect(
      versionAnchorSchema.parse({
        ...anchor,
        locator: { paragraphId: 'para_1', startOffset: 0, endOffset: 1 },
      }).locator,
    ).toEqual({ paragraphId: 'para_1', startOffset: 0, endOffset: 1 })
    expect(
      versionAnchorSchema.safeParse({ ...anchor, contentHash: 'nope' }).success,
    ).toBe(false)
    expect(
      versionAnchorSchema.safeParse({ ...anchor, extra: true }).success,
    ).toBe(false)
  })

  it('parses evidence kinds and links', () => {
    for (const kind of [
      'verify',
      'redact',
      'agent',
      'comment',
      'audit',
    ] as const) {
      expect(versionEvidenceKindSchema.parse(kind)).toBe(kind)
    }
    expect(versionEvidenceKindSchema.safeParse('other').success).toBe(false)

    const link = {
      id: 'ev_1',
      kind: 'verify' as const,
      anchor: {
        documentId: 'doc_1',
        versionId: 'ver_1',
        contentHash: HASH,
      },
      createdAt: '2026-01-01T12:00:00.000Z',
      summary: 'Citation check passed.',
    }
    expect(versionEvidenceLinkSchema.parse(link)).toEqual(link)
    expect(
      versionEvidenceLinkSchema.safeParse({ ...link, kind: 'other' }).success,
    ).toBe(false)
    expect(
      versionEvidenceLinkSchema.safeParse({ ...link, createdAt: 'today' })
        .success,
    ).toBe(false)
  })

  it('parses document version metadata with optional tracker fields', () => {
    const meta = {
      versionId: 'ver_1',
      parentVersionId: null,
      contentHash: HASH,
      authorId: 'usr_1',
      authorName: 'Author',
      createdAt: '2026-01-01T12:00:00.000Z',
      reason: null,
    }
    expect(documentVersionMetaSchema.parse(meta)).toEqual(meta)

    const extended = {
      ...meta,
      parentVersionId: 'ver_0',
      reason: 'Restored',
      documentId: 'doc_1',
      versionNumber: 2,
      restoredFromVersionId: 'ver_0',
      lineage: {
        version: 1 as const,
        baseVersionId: 'ver_0',
        versionId: 'ver_2',
        acceptedOperations: [0],
        paragraphs: [],
      },
    }
    expect(documentVersionMetaSchema.parse(extended)).toEqual(extended)
    expect(
      documentVersionMetaSchema.safeParse({ ...extended, versionNumber: 0 })
        .success,
    ).toBe(false)
  })

  it('accepts full Scribo lineage objects and validates tracker-read lineage fields', () => {
    const meta = {
      versionId: 'ver_2',
      parentVersionId: 'ver_1',
      contentHash: HASH,
      authorId: 'usr_1',
      authorName: 'Author',
      createdAt: '2026-01-01T12:00:00.000Z',
      reason: null,
    }
    const lineage = documentVersionLineageSchema.parse({
      version: 1,
      baseVersionId: 'ver_1',
      versionId: 'ver_2',
      acceptedOperations: [0],
      paragraphs: [
        {
          fromParagraphId: null,
          toParagraphId: 'para_1',
          runs: [
            {
              runIndex: 0,
              segments: [{ fromRunId: null, fromOffset: 0, toOffset: 5 }],
            },
          ],
        },
      ],
      reversals: [
        {
          operation: 0,
          fromRunId: null,
          fromParagraphId: 'para_1',
          rejectOoxmlIds: ['r1'],
        },
      ],
    })
    expect(documentVersionMetaSchema.parse({ ...meta, lineage })).toEqual({
      ...meta,
      lineage,
    })
    expect(
      documentVersionMetaSchema.safeParse({
        ...meta,
        lineage: { version: 1, versionId: 'ver_2', paragraphs: [] },
      }).success,
    ).toBe(false)
  })

  it('parses refusal codes and refusals', () => {
    const codes = [
      'document_not_found',
      'version_not_found',
      'stale_base_version',
      'invalid_lineage',
      'invalid_package',
      'integrity_mismatch',
      'unsupported_construct',
      'unresolvable_identity',
      'ambiguous_identity',
      'missing_property_snapshot',
      'identical_content',
      'anchor_mismatch',
      'version_id_conflict',
    ] as const
    for (const code of codes) {
      expect(trackerRefusalCodeSchema.parse(code)).toBe(code)
    }
    expect(trackerRefusalCodeSchema.safeParse('unknown').success).toBe(false)

    const refusal = {
      code: 'version_not_found' as const,
      message: 'Version ver_9 was not found.',
      versionId: 'ver_9',
      partName: '/word/document.xml',
      paragraphId: 'para_1',
      detail: 'No stored snapshot.',
    }
    expect(trackerRefusalSchema.parse(refusal)).toEqual(refusal)
    expect(
      trackerRefusalSchema.safeParse({
        code: 'version_not_found',
        message: '',
      }).success,
    ).toBe(false)
    expect(
      trackerRefusalSchema.safeParse({
        code: 'not_a_code',
        message: 'Broken.',
      }).success,
    ).toBe(false)
  })
})
