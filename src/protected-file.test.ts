import { describe, expect, it } from 'bun:test'
import { strToU8, unzipSync, zipSync } from 'fflate'

import {
  createFilePassword,
  createInMemoryVersionStore,
  collectHistory,
  protectHistoryFile,
  readHistoryFile,
  writeHistoryFile,
} from './index'

const store = createInMemoryVersionStore({ authorName: 'A. Smith' })
await store.saveVersion({
  documentId: 'lease',
  baseVersionId: null,
  bytes: new TextEncoder().encode('Secret wording'),
  reason: null,
})
const history = await collectHistory(
  { store },
  { documentId: 'lease', title: 'Secret lease', fileExtension: 'md' },
)
const file = await writeHistoryFile(history)
const password = await createFilePassword()
const locked = await protectHistoryFile(file, password)

type About = { formatVersion: number; password: { rounds: number } }

function withProtection(change: (about: About) => void) {
  const files = unzipSync(locked)
  const about: About = JSON.parse(
    new TextDecoder().decode(files['protection.json']),
  )
  change(about)
  return zipSync({
    ...files,
    'protection.json': strToU8(JSON.stringify(about)),
  })
}

describe('a history file with a password', () => {
  it('opens with it, however it is typed', async () => {
    expect(password).toMatch(/^[0-9A-Z]{4}(-[0-9A-Z]{4}){3}$/)
    for (const typed of [password, password.toLowerCase().replace(/-/g, ' ')]) {
      expect(await readHistoryFile(locked, { password: typed })).toEqual(
        history,
      )
    }
  })

  it('takes a password of your own', async () => {
    const own = await protectHistoryFile(file, 'Caf\u00e9 at noon')
    expect(
      await readHistoryFile(own, { password: 'Cafe\u0301 at noon' }),
    ).toEqual(history)
    await expect(
      readHistoryFile(own, { password: 'caf\u00e9 at noon' }),
    ).rejects.toMatchObject({ code: 'wrong_password' })
    await expect(protectHistoryFile(file, 'short')).rejects.toMatchObject({
      code: 'password_too_short',
    })
  })

  it('says what it needs, and gives nothing away', async () => {
    await expect(readHistoryFile(locked)).rejects.toMatchObject({
      code: 'password_needed',
    })
    await expect(
      readHistoryFile(locked, { password: 'something else' }),
    ).rejects.toMatchObject({ code: 'wrong_password' })
    const files = unzipSync(locked)
    expect(Object.keys(files).sort()).toEqual([
      'README.txt',
      'history.sealed',
      'protection.json',
    ])
    for (const content of [locked, ...Object.values(files)]) {
      expect(new TextDecoder('latin1').decode(content)).not.toMatch(
        /Secret|Smith|lease/,
      )
    }
  })

  it('is refused if what it says about itself is off', async () => {
    const read = async (bytes: Uint8Array) =>
      readHistoryFile(bytes, { password })
    // Neither quick to guess, nor so slow that it never opens.
    for (const rounds of [1_000, 1e12]) {
      await expect(
        read(withProtection((about) => (about.password.rounds = rounds))),
      ).rejects.toMatchObject({ code: 'invalid_history_file' })
    }
    await expect(
      read(withProtection((about) => (about.formatVersion = 2))),
    ).rejects.toMatchObject({ code: 'newer_history_file' })
    await expect(
      read(withProtection((about) => (about.password.rounds += 1))),
    ).rejects.toMatchObject({ code: 'wrong_password' })
  })
})
