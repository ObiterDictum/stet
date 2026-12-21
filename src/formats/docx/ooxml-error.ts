import { OoxmlError } from '@scribo/ooxml'

/** Narrows a caught value to a Word/OOXML package error. */
export function isOoxmlError(error: unknown): error is OoxmlError {
  return error instanceof OoxmlError
}
