import { describe, expect, it } from 'bun:test'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import JSZip from 'jszip'

import { markdownFormat } from './formats/markdown'
import {
  chooseVersions,
  collectHistory,
  compareHistoryCopies,
  createHistoryTracker,
  openHistoryStores,
  readHistoryFile,
  writeHistoryFile,
  type DocumentHistory,
} from './index'

const NOW = '2026-03-02T09:00:00.000Z'
const text = (value: string) => new TextEncoder().encode(value)

const WORDINGS = [
  'Rent is 100.',
  'Rent is 100.\n\nSecret: we would take 80.',
  'Rent is 100.\n\nTerm is one year.',
  'Rent is 110.\n\nTerm is one year.',
  'Rent is 110.\n\nTerm is one year.\n\nPets are allowed.',
]

async function trackerFor(history: DocumentHistory) {
  let count = history.versions.length
  const stores = await openHistoryStores(history, {
    now: () => NOW,
    nextVersionId: () => `v${String((count += 1))}`,
  })
  const tracker = createHistoryTracker(stores.store, {
    ...stores,
    format: markdownFormat,
    now: () => NOW,
    nextMilestoneId: () => `m${String(count)}`,
  })
  return { stores, tracker }
}

const EMPTY: DocumentHistory = {
  documentId: 'lease',
  title: 'Lease',
  fileExtension: 'md',
  versions: [],
  milestones: [],
  draftOf: null,
}

async function save(history: DocumentHistory, ...wordings: string[]) {
  const { stores, tracker } = await trackerFor(history)
  let baseVersionId = history.versions.at(-1)?.meta.versionId ?? null
  for (const wording of wordings) {
    const { versionId } = await tracker.saveVersion({
      documentId: 'lease',
      baseVersionId,
      bytes: text(wording),
      reason: `Private note ${String(wording.length)}`,
      authorName: `Author of ${String(baseVersionId)}`,
    })
    await tracker.addMilestone({
      documentId: 'lease',
      label: `Mark ${versionId}`,
    })
    baseVersionId = versionId
  }
  return collectHistory(stores, history)
}

/** Versions v1 to v5. */
const lease = () => save(EMPTY, ...WORDINGS)
const ids = (history: DocumentHistory) =>
  history.versions.map(({ meta }) => meta.versionId)
const sent = async (history: DocumentHistory) =>
  readHistoryFile(await writeHistoryFile(history))

describe('chosen versions', () => {
  it('say how many are missing, and still check out', async () => {
    const part = await sent(await chooseVersions(await lease(), ['v4', 'v1']))
    expect(ids(part)).toEqual(['v1', 'v4'])
    expect(part.versions[0]!.meta.leftOutBefore).toBeUndefined()
    expect(part.versions[1]!.meta.leftOutBefore).toMatchObject({
      count: 2,
      afterVersionId: 'v1',
    })
    expect(part.milestones.map(({ label }) => label)).toEqual([
      'Mark v1',
      'Mark v4',
    ])
    const { tracker } = await trackerFor(part)
    expect((await tracker.listHistory('lease')).isValid).toBe(true)
  })

  it('keep nothing of what the others held', async () => {
    const whole = await lease()
    const zip = await JSZip.loadAsync(
      await writeHistoryFile(await chooseVersions(whole, ['v1', 'v4'])),
    )
    expect(
      Object.values(zip.files)
        .filter(({ dir }) => !dir)
        .map(({ name }) => name),
    ).toEqual(['README.txt', 'history.json', 'versions/1.md', 'versions/4.md'])
    const readme = await zip.file('README.txt')!.async('string')
    expect(readme).toContain('(2 versions are not included here)')
    const everything =
      readme + (await zip.file('history.json')!.async('string'))
    for (const { meta } of whole.versions) {
      if (['v1', 'v4'].includes(meta.versionId)) continue
      expect(everything).not.toContain(meta.contentHash)
      expect(everything).not.toContain(meta.authorName)
      expect(everything).not.toContain(`Mark ${meta.versionId}`)
    }
    expect(everything).not.toContain('v5')
  })

  it('are the whole history if all are chosen', async () => {
    const whole = await lease()
    expect(await chooseVersions(whole, ids(whole))).toEqual(whole)
  })

  it('can be chosen again from a copy that already lacks some', async () => {
    const whole = await lease()
    const twice = await chooseVersions(
      await chooseVersions(whole, ['v1', 'v3', 'v5']),
      ['v5'],
    )
    expect(twice).toEqual(await chooseVersions(whole, ['v5']))
    expect((await sent(twice)).versions[0]!.meta.leftOutBefore?.count).toBe(4)
  })

  it('must exist, and there must be some', async () => {
    const whole = await lease()
    for (const chosen of [[], ['v1', 'nope']]) {
      await expect(chooseVersions(whole, chosen)).rejects.toMatchObject({
        code: 'version_not_found',
      })
    }
  })

  it('can be checked from the description of the format alone', async () => {
    const zip = await JSZip.loadAsync(
      await writeHistoryFile(await chooseVersions(await lease(), ['v2', 'v5'])),
    )
    const manifest = JSON.parse(await zip.file('history.json')!.async('string'))
    const sha256 = (value: string) =>
      createHash('sha256').update(value).digest('hex')
    let digest: string | null = null
    for (const { leftOutBefore, ...entry } of manifest.versions) {
      if (leftOutBefore) {
        expect(leftOutBefore.digestBefore).toBe(digest)
        digest = leftOutBefore.digestAfter
      }
      // These entries hold nothing nested, so sorting the top is enough.
      const canonical = JSON.stringify(entry, Object.keys(entry).sort())
      digest = sha256(`${digest ?? 'document-history-v1'}\n${canonical}`)
    }
    expect(digest).toBe(manifest.historyDigest)
  })

  it('still open from a file made by the first release', async () => {
    const file = await readFile(
      new URL('../test/history-file/version-1-chosen.stet', import.meta.url),
    )
    const history = await readHistoryFile(new Uint8Array(file))
    expect(ids(history)).toEqual(['v2', 'v4'])
    expect(
      (await compareHistoryCopies(await lease(), history)).commonVersionId,
    ).toBe('v4')
  })

  it('are refused if anything around a gap was altered', async () => {
    const part = await chooseVersions(await lease(), ['v1', 'v4'])
    const [first, last] = part.versions
    const gap = last!.meta.leftOutBefore!
    const write = (versions: DocumentHistory['versions']) =>
      writeHistoryFile({ ...part, versions, milestones: [] })
    await expect(
      write([
        { ...first!, meta: { ...first!.meta, authorName: 'Someone else' } },
        last!,
      ]),
    ).rejects.toMatchObject({ code: 'history_rewritten' })
    await expect(
      write([
        first!,
        {
          ...last!,
          meta: {
            ...last!.meta,
            leftOutBefore: { ...gap, afterVersionId: 'v9' },
          },
        },
      ]),
    ).rejects.toMatchObject({ code: 'invalid_lineage' })
    await expect(
      write([
        first!,
        { ...last!, meta: { ...last!.meta, parentVersionId: 'v1' } },
      ]),
    ).rejects.toMatchObject({ code: 'invalid_lineage' })
    // Without the note, the missing versions are simply missing.
    const { leftOutBefore: _, ...meta } = last!.meta
    await expect(write([first!, { ...last!, meta }])).rejects.toMatchObject({
      code: 'invalid_lineage',
    })
    // A milestone still says which place in the history its version had.
    await expect(
      writeHistoryFile({
        ...part,
        versions: [
          first!,
          {
            ...last!,
            meta: { ...last!.meta, leftOutBefore: { ...gap, count: 1 } },
          },
        ],
      }),
    ).rejects.toMatchObject({ code: 'history_rewritten' })
  })
})

describe('a history with versions left out', () => {
  it('does not say who wrote what may have come from those', async () => {
    const part = await chooseVersions(await lease(), ['v1', 'v4', 'v5'])
    const { tracker } = await trackerFor(part)
    const found = Object.fromEntries(
      (await tracker.blameVersion('lease')).paragraphs.map((paragraph) => [
        paragraph.text,
        paragraph.resolved ? paragraph.versionId : paragraph.refusal?.code,
      ]),
    )
    expect(found).toEqual({
      'Rent is 110.': 'versions_left_out',
      'Term is one year.': 'versions_left_out',
      'Pets are allowed.': 'v5',
    })
    await expect(
      tracker.blameVersion('lease', undefined, { strict: true }),
    ).rejects.toMatchObject({ code: 'versions_left_out' })
  })

  it('knows who wrote what was already there before the gap', async () => {
    const part = await chooseVersions(await lease(), ['v1', 'v3'])
    const { tracker } = await trackerFor(part)
    const [rent, term] = (await tracker.blameVersion('lease')).paragraphs
    expect(rent!.versionId).toBe('v1')
    expect(term!.refusal?.code).toBe('versions_left_out')
  })

  it('knows who reworded something later', async () => {
    const part = await chooseVersions(await lease(), ['v4'])
    const next = await save(part, 'Rent is 115.\n\nTerm is one year.')
    const { tracker } = await trackerFor(next)
    const [rent, term] = (await tracker.blameVersion('lease')).paragraphs
    expect(rent!.versionId).toBe(ids(next).at(-1)!)
    expect(term!.refusal?.code).toBe('versions_left_out')
  })

  it('does not credit whoever brought back a version it lacks', async () => {
    const { stores, tracker } = await trackerFor(await lease())
    const { meta } = await tracker.restoreVersion({
      documentId: 'lease',
      targetVersionId: 'v3',
      reason: null,
    })
    const part = await sent(
      await chooseVersions(await collectHistory(stores, EMPTY), [
        'v5',
        meta.versionId,
      ]),
    )
    const opened = await trackerFor(part)
    const { paragraphs } = await opened.tracker.blameVersion('lease')
    expect(paragraphs.map(({ resolved }) => resolved)).toEqual([false, false])
    const trace = await opened.tracker.traceParagraphs('lease')
    expect(trace.paragraphs.at(-1)!.firstVersionId).toBe('v5')
  })
})

describe('a copy with versions left out', () => {
  it('is compared with the whole history', async () => {
    const whole = await lease()
    const part = await sent(await chooseVersions(whole, ['v1', 'v4']))
    expect(await compareHistoryCopies(whole, part)).toMatchObject({
      relation: 'behind',
      commonVersionId: 'v4',
      newMilestones: [],
    })
    expect(
      await compareHistoryCopies(whole, await chooseVersions(whole, ['v5'])),
    ).toMatchObject({ relation: 'same', commonVersionId: 'v5' })
  })

  it('can be carried on from and returned', async () => {
    const whole = await lease()
    const part = await sent(await chooseVersions(whole, ['v2', 'v5']))
    const returned = await sent(await save(part, 'Rent is 115.'))
    expect(await compareHistoryCopies(whole, returned)).toMatchObject({
      relation: 'ahead',
      commonVersionId: 'v5',
    })
    const mine = await save(whole, 'Rent is 120.')
    expect(await compareHistoryCopies(mine, returned)).toMatchObject({
      relation: 'diverged',
      commonVersionId: 'v5',
    })
  })

  it('shows a version that was altered, whatever follows it', async () => {
    const whole = await lease()
    const other = await save(
      await chooseVersions(whole, ['v1']),
      'Something else.',
      ...WORDINGS.slice(2),
    )
    const forged = await chooseVersions(other, [ids(other)[0]!, ids(other)[4]!])
    expect(await compareHistoryCopies(whole, forged)).toMatchObject({
      relation: 'diverged',
      commonVersionId: 'v1',
    })
  })

  it('is unclear where neither says enough', async () => {
    const whole = await lease()
    const upTo3 = await chooseVersions(whole, ['v1', 'v2', 'v3'])
    const last = await chooseVersions(whole, ['v1', 'v5'])
    expect(await compareHistoryCopies(upTo3, last)).toMatchObject({
      relation: 'unclear',
      commonVersionId: 'v1',
    })
  })
})
