import { describe, expect, it } from 'bun:test'

import type { DocumentVersionLineage } from '@scribo/contracts'
import type { DocumentVersionMeta } from '@scribo/core'

import {
  assertValidVersionChain,
  getVersionAncestry,
  sha256Hex,
  verifySnapshotIntegrity,
  verifyVersionChain,
} from './chain'
import { TrackerRefusalError } from './errors'

const encoder = new TextEncoder()
const FIXED_DATE = '2026-01-15T10:00:00.000Z'
const HASH_A = 'a'.repeat(64)

function versionMeta(
  input: Pick<DocumentVersionMeta, 'versionId' | 'parentVersionId'> &
    Partial<DocumentVersionMeta>,
): DocumentVersionMeta {
  return {
    contentHash: HASH_A,
    authorId: 'user-1',
    authorName: 'A. Smith',
    createdAt: FIXED_DATE,
    reason: null,
    ...input,
  }
}

function lineage(
  baseVersionId: string,
  versionId: string,
): DocumentVersionLineage {
  return {
    version: 1,
    baseVersionId,
    versionId,
    acceptedOperations: [],
    paragraphs: [],
  }
}

function captureRefusal(
  operation: () => unknown,
  code: TrackerRefusalError['code'],
): TrackerRefusalError {
  try {
    operation()
  } catch (error) {
    expect(error).toBeInstanceOf(TrackerRefusalError)
    const refusal = error as TrackerRefusalError
    expect(refusal.code).toBe(code)
    return refusal
  }
  throw new Error(`Expected TrackerRefusalError(${code}).`)
}

describe('sha256Hex', () => {
  it('hashes bytes deterministically to lowercase hex', async () => {
    expect(await sha256Hex(encoder.encode(''))).toBe(
      'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
    )
    expect(await sha256Hex(encoder.encode('abc'))).toBe(
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    )
    const bytes = encoder.encode('xxabc')
    const sliced = bytes.subarray(2)
    expect(await sha256Hex(sliced)).toBe(await sha256Hex(encoder.encode('abc')))
  })
})

describe('verifySnapshotIntegrity', () => {
  it('accepts bytes matching the recorded content hash', async () => {
    const bytes = encoder.encode('snapshot bytes')
    const snapshot = {
      meta: versionMeta({
        versionId: 'ver_1',
        parentVersionId: null,
        contentHash: await sha256Hex(bytes),
      }),
      bytes,
    }
    await expect(verifySnapshotIntegrity(snapshot)).resolves.toBeUndefined()
  })

  it('refuses tampered bytes with integrity_mismatch', async () => {
    const bytes = encoder.encode('snapshot bytes')
    const meta = versionMeta({
      versionId: 'ver_1',
      parentVersionId: null,
      contentHash: await sha256Hex(bytes),
    })
    const tampered = new Uint8Array(bytes)
    tampered[0] = (tampered[0] ?? 0) ^ 0xff

    try {
      await verifySnapshotIntegrity({ meta, bytes: tampered })
    } catch (error) {
      expect(error).toBeInstanceOf(TrackerRefusalError)
      const refusal = error as TrackerRefusalError
      expect(refusal.code).toBe('integrity_mismatch')
      expect(refusal.refusal.versionId).toBe('ver_1')
      return
    }
    throw new Error('Expected integrity_mismatch refusal.')
  })
})

describe('verifyVersionChain', () => {
  const v1 = versionMeta({ versionId: 'ver_1', parentVersionId: null })
  const v2 = versionMeta({ versionId: 'ver_2', parentVersionId: 'ver_1' })
  const v3 = versionMeta({ versionId: 'ver_3', parentVersionId: 'ver_2' })

  it('treats an empty history as valid with no root or latest', () => {
    expect(verifyVersionChain([])).toEqual({
      isValid: true,
      rootVersionId: null,
      latestVersionId: null,
      ordered: [],
      issues: [],
    })
  })

  it('accepts a single root version', () => {
    const report = verifyVersionChain([v1])
    expect(report.isValid).toBe(true)
    expect(report.rootVersionId).toBe('ver_1')
    expect(report.latestVersionId).toBe('ver_1')
    expect(report.ordered.map((version) => version.versionId)).toEqual([
      'ver_1',
    ])
    expect(report.issues).toEqual([])
  })

  it('orders a linear chain oldest to latest regardless of input order', () => {
    const report = verifyVersionChain([v3, v1, v2])
    expect(report.isValid).toBe(true)
    expect(report.rootVersionId).toBe('ver_1')
    expect(report.latestVersionId).toBe('ver_3')
    expect(report.ordered.map((version) => version.versionId)).toEqual([
      'ver_1',
      'ver_2',
      'ver_3',
    ])
    expect(report.issues).toEqual([])
  })

  it('detects duplicate version ids as version_id_conflict', () => {
    const duplicate = versionMeta({
      versionId: 'ver_2',
      parentVersionId: 'ver_1',
      contentHash: 'b'.repeat(64),
    })
    const report = verifyVersionChain([v1, v2, duplicate])
    expect(report.isValid).toBe(false)
    const issue = report.issues.find(
      (candidate) => candidate.code === 'version_id_conflict',
    )
    expect(issue?.versionId).toBe('ver_2')
    expect(issue?.message).toContain('ver_2')
  })

  it('detects a history with no root version', () => {
    const report = verifyVersionChain([
      versionMeta({ versionId: 'ver_2', parentVersionId: 'ver_1' }),
      versionMeta({ versionId: 'ver_3', parentVersionId: 'ver_2' }),
    ])
    expect(report.isValid).toBe(false)
    expect(report.rootVersionId).toBeNull()
    expect(
      report.issues.some(
        (issue) =>
          issue.code === 'invalid_lineage' &&
          issue.message.includes('no root version'),
      ),
    ).toBe(true)
  })

  it('detects multiple roots', () => {
    const secondRoot = versionMeta({
      versionId: 'ver_other',
      parentVersionId: null,
    })
    const report = verifyVersionChain([v1, secondRoot])
    expect(report.isValid).toBe(false)
    expect(report.rootVersionId).toBeNull()
    expect(report.latestVersionId).toBeNull()
    expect(
      report.issues.some(
        (issue) =>
          issue.code === 'invalid_lineage' &&
          issue.message.includes('root versions'),
      ),
    ).toBe(true)
  })

  it('detects an orphan whose parent is missing', () => {
    const orphan = versionMeta({
      versionId: 'ver_orphan',
      parentVersionId: 'ver_missing',
    })
    const report = verifyVersionChain([v1, orphan])
    expect(report.isValid).toBe(false)
    expect(report.latestVersionId).toBeNull()
    const issue = report.issues.find(
      (candidate) =>
        candidate.code === 'invalid_lineage' &&
        candidate.versionId === 'ver_orphan',
    )
    expect(issue?.message).toContain('ver_missing')
  })

  it('detects a cycle', () => {
    const report = verifyVersionChain([
      v1,
      versionMeta({ versionId: 'ver_2', parentVersionId: 'ver_3' }),
      versionMeta({ versionId: 'ver_3', parentVersionId: 'ver_2' }),
    ])
    expect(report.isValid).toBe(false)
    expect(report.latestVersionId).toBeNull()
    expect(
      report.issues.some(
        (issue) =>
          issue.code === 'invalid_lineage' &&
          issue.message.toLowerCase().includes('cycle'),
      ),
    ).toBe(true)
  })

  it('detects a fork where two versions share one parent', () => {
    const branch = versionMeta({
      versionId: 'ver_branch',
      parentVersionId: 'ver_1',
    })
    const report = verifyVersionChain([v1, v2, branch])
    expect(report.isValid).toBe(false)
    expect(report.latestVersionId).toBeNull()
    expect(
      report.issues.some(
        (issue) =>
          issue.code === 'invalid_lineage' &&
          issue.message.includes('strictly linear'),
      ),
    ).toBe(true)
  })

  it('detects lineage baseVersionId that disagrees with parentVersionId', () => {
    const mismatched = versionMeta({
      versionId: 'ver_2',
      parentVersionId: 'ver_1',
      lineage: lineage('ver_0', 'ver_2'),
    })
    const report = verifyVersionChain([v1, mismatched])
    expect(report.isValid).toBe(false)
    const issue = report.issues.find(
      (candidate) =>
        candidate.code === 'invalid_lineage' &&
        candidate.message.includes('lineage base ver_0'),
    )
    expect(issue?.versionId).toBe('ver_2')
  })

  it('detects lineage versionId that disagrees with meta.versionId', () => {
    const mismatched = versionMeta({
      versionId: 'ver_2',
      parentVersionId: 'ver_1',
      lineage: lineage('ver_1', 'ver_9'),
    })
    const report = verifyVersionChain([v1, mismatched])
    expect(report.isValid).toBe(false)
    const issue = report.issues.find(
      (candidate) =>
        candidate.code === 'invalid_lineage' &&
        candidate.message.includes('naming version ver_9'),
    )
    expect(issue?.versionId).toBe('ver_2')
  })

  it('validates restore provenance against earlier versions in the chain', () => {
    const validRestore = versionMeta({
      versionId: 'ver_2',
      parentVersionId: 'ver_1',
      restoredFromVersionId: 'ver_1',
    })
    expect(verifyVersionChain([v1, validRestore]).isValid).toBe(true)

    const missingOrigin = versionMeta({
      versionId: 'ver_2',
      parentVersionId: 'ver_1',
      restoredFromVersionId: 'ver_missing',
    })
    const missingReport = verifyVersionChain([v1, missingOrigin])
    expect(missingReport.isValid).toBe(false)
    const missingIssue = missingReport.issues.find(
      (candidate) =>
        candidate.code === 'invalid_lineage' &&
        candidate.versionId === 'ver_2' &&
        candidate.message.includes('ver_missing'),
    )
    expect(missingIssue).toBeDefined()

    const selfOrigin = versionMeta({
      versionId: 'ver_2',
      parentVersionId: 'ver_1',
      restoredFromVersionId: 'ver_2',
    })
    const selfReport = verifyVersionChain([v1, selfOrigin])
    expect(selfReport.isValid).toBe(false)
    expect(
      selfReport.issues.some(
        (candidate) =>
          candidate.code === 'invalid_lineage' &&
          candidate.versionId === 'ver_2' &&
          candidate.message.includes('not an earlier version'),
      ),
    ).toBe(true)

    const laterOrigin = versionMeta({
      versionId: 'ver_2',
      parentVersionId: 'ver_1',
      restoredFromVersionId: 'ver_3',
    })
    const laterReport = verifyVersionChain([v1, laterOrigin, v3])
    expect(laterReport.isValid).toBe(false)
    expect(
      laterReport.issues.some(
        (candidate) =>
          candidate.code === 'invalid_lineage' &&
          candidate.versionId === 'ver_2' &&
          candidate.message.includes('not an earlier version'),
      ),
    ).toBe(true)
  })
})

describe('assertValidVersionChain', () => {
  it('returns the ordered chain when valid', () => {
    const v1 = versionMeta({ versionId: 'ver_1', parentVersionId: null })
    const v2 = versionMeta({ versionId: 'ver_2', parentVersionId: 'ver_1' })
    expect(
      assertValidVersionChain([v2, v1]).map((version) => version.versionId),
    ).toEqual(['ver_1', 'ver_2'])
  })

  it('throws the first chain issue as TrackerRefusalError', () => {
    const v1 = versionMeta({ versionId: 'ver_1', parentVersionId: null })
    const branch = versionMeta({
      versionId: 'ver_2',
      parentVersionId: 'ver_1',
    })
    const secondBranch = versionMeta({
      versionId: 'ver_3',
      parentVersionId: 'ver_1',
    })
    const refusal = captureRefusal(
      () => assertValidVersionChain([v1, branch, secondBranch]),
      'invalid_lineage',
    )
    expect(refusal.refusal.message).toContain('strictly linear')
  })
})

describe('getVersionAncestry', () => {
  const v1 = versionMeta({ versionId: 'ver_1', parentVersionId: null })
  const v2 = versionMeta({ versionId: 'ver_2', parentVersionId: 'ver_1' })
  const v3 = versionMeta({ versionId: 'ver_3', parentVersionId: 'ver_2' })

  it('returns the chain from the root through the requested version', () => {
    expect(
      getVersionAncestry([v3, v1, v2], 'ver_2').map(
        (version) => version.versionId,
      ),
    ).toEqual(['ver_1', 'ver_2'])
    expect(
      getVersionAncestry([v1, v2, v3], 'ver_3').map(
        (version) => version.versionId,
      ),
    ).toEqual(['ver_1', 'ver_2', 'ver_3'])
  })

  it('refuses an unknown version with version_not_found', () => {
    const refusal = captureRefusal(
      () => getVersionAncestry([v1, v2], 'ver_9'),
      'version_not_found',
    )
    expect(refusal.refusal.versionId).toBe('ver_9')
  })

  it('refuses an invalid history before resolving ancestry', () => {
    captureRefusal(
      () =>
        getVersionAncestry(
          [
            v1,
            versionMeta({ versionId: 'ver_2', parentVersionId: 'ver_1' }),
            versionMeta({ versionId: 'ver_3', parentVersionId: 'ver_1' }),
          ],
          'ver_2',
        ),
      'invalid_lineage',
    )
  })
})
