import { parseDocx } from '@scribo/ooxml'

import { DocumentFormatError, type DocumentFormat } from '../../model'
import { toTrackedDocument } from './convert'
import { isOoxmlError } from './ooxml-error'

/** Word (`.docx`) converter for the neutral tracker model. */
export const docxFormat: DocumentFormat = {
  id: 'docx',
  async read(bytes) {
    try {
      return toTrackedDocument(await parseDocx(bytes))
    } catch (error) {
      if (isOoxmlError(error)) {
        throw new DocumentFormatError(error.message, {
          formatId: 'docx',
          code: error.code,
        })
      }
      if (error instanceof DocumentFormatError) throw error
      throw error
    }
  },
}
