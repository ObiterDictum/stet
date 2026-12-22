import { DocumentFormatError } from './model'
import {
  trackerRefusalSchema,
  type TrackerRefusal,
  type TrackerRefusalCode,
} from './schema'
import { isVersionStoreErrorLike } from './storage'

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
    case 'history_rewritten':
      return 'The document history does not match the recorded receipt.'
    case 'invalid_receipt':
      return 'The history receipt is malformed.'
    case 'invalid_milestone':
      return 'The milestone is invalid.'
    case 'milestone_conflict':
      return 'A milestone with the same label already exists for the document.'
    case 'drafts_unavailable':
      return 'Separate drafts are not configured for this tracker.'
    case 'undecided_changes':
      return 'Some changes still need a choice.'
    case 'invalid_history_file':
      return 'The history file is invalid.'
    case 'newer_history_file':
      return 'The history file was made by a newer version of Stet.'
    case 'versions_left_out':
      return 'This may come from a version that this copy does not include.'
    case 'document_exists':
      return 'The document is already in the library.'
    case 'newer_library':
      return 'The library was made by a newer version of Stet.'
    case 'library_locked':
      return 'The library is encrypted, and this computer has no key to it.'
    case 'wrong_recovery_code':
      return 'That is not the recovery code of this library.'
    case 'already_encrypted':
      return 'The library is already encrypted.'
    case 'not_encrypted':
      return 'The library has to be encrypted first.'
    case 'backup_unavailable':
      return 'The backup is not there. Its drive may not be connected.'
    case 'confirmation_mismatch':
      return 'Something was changed after it was confirmed.'
    case 'password_needed':
      return 'The file needs a password.'
    case 'wrong_password':
      return 'That is not the password, or the file is damaged.'
    case 'password_too_short':
      return 'The password is too short.'
    case 'document_final':
      return 'The document has a final version and cannot accept further changes.'
    case 'milestones_unavailable':
      return 'Milestone support is not configured for this tracker.'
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

function formatRefusalCode(code: string | undefined): TrackerRefusalCode {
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
    default:
      return 'invalid_package'
  }
}

export function toTrackerRefusalError(
  error: unknown,
  context?: TrackerRefusalContext,
): TrackerRefusalError {
  if (error instanceof TrackerRefusalError) return error

  if (isVersionStoreErrorLike(error)) {
    return new TrackerRefusalError(error.code, error.message, context)
  }

  if (error instanceof DocumentFormatError) {
    return new TrackerRefusalError(
      formatRefusalCode(error.code),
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
    isVersionStoreErrorLike(error) ||
    error instanceof DocumentFormatError
  ) {
    return toTrackerRefusalError(error, context)
  }
  return null
}
