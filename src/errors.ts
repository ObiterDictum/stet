import { DocumentPersistenceError } from '@scribo/core'
import { OoxmlError, type OoxmlErrorCode } from '@scribo/ooxml'

import { DocumentFormatError } from './model'
import {
  trackerRefusalSchema,
  type TrackerRefusal,
  type TrackerRefusalCode,
} from './schema'

export type TrackerRefusalContext = {
  readonly versionId?: string
  readonly partName?: string
  readonly paragraphId?: string
}

const MAX_MESSAGE_LENGTH = 10_000

function clipMessage(message: string): string {
  if (message.length === 0)
    return 'The tracker refused the requested operation.'
  return message.length > MAX_MESSAGE_LENGTH
    ? message.slice(0, MAX_MESSAGE_LENGTH)
    : message
}

function defaultMessage(code: TrackerRefusalCode): string {
  switch (code) {
    case 'document_not_found':
      return 'The document was not found.'
    case 'version_not_found':
      return 'The requested document version was not found.'
    case 'stale_base_version':
      return 'The document has newer saved history than the requested base version.'
    case 'invalid_lineage':
      return 'The document version lineage is invalid.'
    case 'invalid_package':
      return 'The document package is invalid.'
    case 'integrity_mismatch':
      return 'The document version content does not match its recorded hash.'
    case 'unsupported_construct':
      return 'The document contains an unsupported construct.'
    case 'unresolvable_identity':
      return 'A document element could not be matched to a previous version.'
    case 'ambiguous_identity':
      return 'A document element matches multiple previous elements.'
    case 'missing_property_snapshot':
      return 'A tracked formatting change is missing its previous property snapshot.'
    case 'identical_content':
      return 'The requested version already has identical content to the latest version.'
    case 'anchor_mismatch':
      return 'The version anchor does not match the saved document history.'
    case 'version_id_conflict':
      return 'A document version identifier appears more than once.'
  }
}

function buildRefusal(
  code: TrackerRefusalCode,
  message: string | undefined,
  context?: TrackerRefusalContext,
  detail?: string,
): TrackerRefusal {
  return trackerRefusalSchema.parse({
    code,
    message: clipMessage(message ?? defaultMessage(code)),
    ...(context?.versionId === undefined
      ? {}
      : { versionId: context.versionId }),
    ...(context?.partName === undefined ? {} : { partName: context.partName }),
    ...(context?.paragraphId === undefined
      ? {}
      : { paragraphId: context.paragraphId }),
    ...(detail === undefined
      ? {}
      : { detail: detail.slice(0, MAX_MESSAGE_LENGTH) }),
  })
}

/**
 * An explicit refusal from the tracker layer. Refusals never silently drop
 * content or misattribute authorship; callers receive a typed code and a
 * structured refusal record.
 */
export class TrackerRefusalError extends Error {
  readonly refusal: TrackerRefusal
  readonly code: TrackerRefusalCode

  constructor(
    refusalOrCode: TrackerRefusal | TrackerRefusalCode,
    message?: string,
    context?: TrackerRefusalContext,
  ) {
    const refusal =
      typeof refusalOrCode === 'string'
        ? buildRefusal(refusalOrCode, message, context)
        : trackerRefusalSchema.parse(refusalOrCode)
    super(refusal.message)
    this.name = 'TrackerRefusalError'
    this.refusal = refusal
    this.code = refusal.code
  }

  toRefusal(): TrackerRefusal {
    return this.refusal
  }
}

export function isTrackerRefusalError(
  error: unknown,
): error is TrackerRefusalError {
  return error instanceof TrackerRefusalError
}

function ooxmlRefusalCode(code: OoxmlErrorCode): TrackerRefusalCode {
  switch (code) {
    case 'invalid-package':
    case 'package-limits-exceeded':
    case 'invalid-xml-part':
    case 'invalid-model-json':
      return 'invalid_package'
    case 'model-node-not-found':
    case 'comment-anchor-unresolved':
      return 'unresolvable_identity'
    case 'model-node-not-editable':
    case 'invalid-document-edit':
    case 'last-paragraph-required':
    case 'invalid-tracked-change-decision':
    case 'comment-export-failed':
    case 'serialisation-failed':
      return 'unsupported_construct'
  }
}

export function toTrackerRefusalError(
  error: unknown,
  context?: TrackerRefusalContext,
): TrackerRefusalError {
  if (error instanceof TrackerRefusalError) return error

  if (error instanceof DocumentPersistenceError) {
    const code: TrackerRefusalCode =
      error.code === 'document_not_found'
        ? 'document_not_found'
        : error.code === 'version_not_found'
          ? 'version_not_found'
          : 'stale_base_version'
    return new TrackerRefusalError(code, error.message, context)
  }

  if (error instanceof DocumentFormatError) {
    return new TrackerRefusalError('invalid_package', error.message, context)
  }

  if (error instanceof OoxmlError) {
    return new TrackerRefusalError(
      ooxmlRefusalCode(error.code),
      error.message,
      context,
    )
  }

  throw error
}

export function asTrackerRefusalError(
  error: unknown,
  context?: TrackerRefusalContext,
): TrackerRefusalError | null {
  if (
    error instanceof TrackerRefusalError ||
    error instanceof DocumentPersistenceError ||
    error instanceof DocumentFormatError ||
    error instanceof OoxmlError
  ) {
    return toTrackerRefusalError(error, context)
  }
  return null
}
