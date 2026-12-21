import { describe, expect, it } from 'bun:test'

import { DocumentPersistenceError } from '@scribo/core'
import { OoxmlError } from '@scribo/ooxml'

import {
  asTrackerRefusalError,
  toTrackerRefusalError,
  TrackerRefusalError,
} from './errors'
import { DocumentFormatError } from './model'
import { VersionStoreError } from './storage'

describe('tracker error conversion', () => {
  it('maps tracker, persistence, and OOXML errors to typed refusals', () => {
    const refusal = new TrackerRefusalError('version_not_found', 'Missing.')
    expect(toTrackerRefusalError(refusal)).toBe(refusal)
    expect(
      toTrackerRefusalError(
        new DocumentPersistenceError('stale_base_version', 'Stale.'),
      ).code,
    ).toBe('stale_base_version')
    expect(toTrackerRefusalError(new OoxmlError('invalid-package')).code).toBe(
      'invalid_package',
    )
  })

  it('re-throws unknown errors instead of disguising them as unsupported_construct', () => {
    const unexpected = new TypeError('transport failed')
    expect(() => toTrackerRefusalError(unexpected)).toThrow(unexpected)
    expect(() => toTrackerRefusalError('transport failed')).toThrow(
      'transport failed',
    )
    expect(asTrackerRefusalError(unexpected)).toBeNull()
    expect(
      asTrackerRefusalError(
        new DocumentPersistenceError('document_not_found', 'Missing.'),
      )?.code,
    ).toBe('document_not_found')
  })

  it('maps tracker storage and format errors with the same refusal codes', () => {
    expect(
      toTrackerRefusalError(
        new VersionStoreError('stale_base_version', 'Stale.'),
      ).code,
    ).toBe('stale_base_version')
    expect(
      asTrackerRefusalError(
        Object.assign(new Error('Missing.'), {
          code: 'version_not_found',
        }),
      )?.code,
    ).toBe('version_not_found')
    expect(
      toTrackerRefusalError(
        new DocumentFormatError('Invalid node.', {
          formatId: 'docx',
          code: 'model-node-not-found',
        }),
      ).code,
    ).toBe('unresolvable_identity')
    expect(
      toTrackerRefusalError(
        new DocumentFormatError('Unsupported edit.', {
          formatId: 'docx',
          code: 'invalid-document-edit',
        }),
      ).code,
    ).toBe('unsupported_construct')
    expect(
      toTrackerRefusalError(
        new DocumentFormatError('Invalid UTF-8.', {
          formatId: 'markdown',
          code: 'invalid-utf8',
        }),
      ).code,
    ).toBe('invalid_package')
  })
})
