import type { OoxmlDocument } from '@scribo/ooxml'

import { verifyAnchorLocator } from '../../anchors'
import {
  compareDocuments,
  type CompareOoxmlDocumentsOptions,
  type VersionComparison,
} from '../../compare'
import type { TrackerRefusal, VersionLocator } from '../../schema'
import { toTrackedDocument } from './convert'

/** Compatibility wrapper that compares two parsed Word documents. */
export function compareOoxmlDocuments(
  fromDoc: OoxmlDocument,
  toDoc: OoxmlDocument,
  options: CompareOoxmlDocumentsOptions = {},
): VersionComparison {
  return compareDocuments(
    toTrackedDocument(fromDoc),
    toTrackedDocument(toDoc),
    options,
  )
}

/** Compatibility wrapper that verifies an anchor locator on a parsed Word document. */
export function verifyOoxmlAnchorLocator(
  document: OoxmlDocument,
  locator: VersionLocator,
  versionId: string,
): TrackerRefusal | null {
  return verifyAnchorLocator(toTrackedDocument(document), locator, versionId)
}
