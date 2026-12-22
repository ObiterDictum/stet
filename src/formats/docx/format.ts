import { dropLostComments } from '@scribo/core'
import { combineDocx, parseDocx } from '@scribo/ooxml'

import { DocumentFormatError, type DocumentFormat } from '../../model'
import { toTrackedDocument } from './convert'
import { isOoxmlError } from './ooxml-error'
import { readDocxViews } from './views'

function toFormatError(error: unknown): unknown {
  return isOoxmlError(error)
    ? new DocumentFormatError(error.message, {
        formatId: 'docx',
        code: error.code,
      })
    : error
}

/** Word (`.docx`) converter for the neutral tracker model. */
export const docxFormat: DocumentFormat = {
  id: 'docx',
  async read(bytes) {
    try {
      return toTrackedDocument(await parseDocx(bytes))
    } catch (error) {
      throw toFormatError(error)
    }
  },
  async readViews(bytes) {
    try {
      return await readDocxViews(bytes)
    } catch (error) {
      throw toFormatError(error)
    }
  },
  async combine({ base, current, draft, align, choices }) {
    try {
      const combined = await combineDocx(
        { base, current, draft },
        { align, choices },
      )
      if (combined.bytes === null) return combined
      const dropLost = dropLostComments(await parseDocx(current))
      return { ...combined, bytes: await dropLost(combined.bytes) }
    } catch (error) {
      throw toFormatError(error)
    }
  },
}
