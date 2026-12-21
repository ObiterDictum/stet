import { describe, expect, it } from 'bun:test'

import { DocumentPersistenceError } from '@scribo/core'
import { OoxmlError } from '@scribo/ooxml'

import {
  asTrackerRefusalError,
  toTrackerRefusalError,
  TrackerRefusalError,
} from './errors'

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
})
