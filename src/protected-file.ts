import { strFromU8, strToU8, zipSync } from 'fflate'
import { z } from 'zod'

import { TrackerRefusalError } from './errors'
import { readFilePassword } from './recovery-code'
import { createSealer, fromBase64, toBase64 } from './seal'

export const PROTECTION = 'protection.json'
export const PROTECTED = 'history.sealed'
const FORMAT = 'stet-protected-history'
const PLACE = 'protected history file'
const ROUNDS = 600_000
/** A file could otherwise ask for so many that opening it never ends. */
const MAX_ROUNDS = 10_000_000
const SHORTEST_PASSWORD = 10

const protectionSchema = z
  .object({
    format: z.literal(FORMAT),
    formatVersion: z.literal(1),
    password: z
      .object({
        method: z.literal('pbkdf2-sha256'),
        rounds: z.number().int().min(ROUNDS).max(MAX_ROUNDS),
        salt: z.string().min(22).max(100),
      })
      .strict(),
  })
  .strict()
const headSchema = z.object({
  format: z.literal(FORMAT),
  formatVersion: z.number().int(),
})

const invalid = () =>
  new TrackerRefusalError(
    'invalid_history_file',
    'What the file says about its password cannot be read.',
  )

async function sealerFor(password: string, salt: Uint8Array, rounds: number) {
  const { subtle } = globalThis.crypto
  const from = await subtle.importKey(
    'raw',
    new TextEncoder().encode(await readFilePassword(password)),
    'PBKDF2',
    false,
    ['deriveBits'],
  )
  const bits = await subtle.deriveBits(
    {
      name: 'PBKDF2',
      hash: 'SHA-256',
      salt: new Uint8Array(salt),
      iterations: rounds,
    },
    from,
    256,
  )
  return createSealer(new Uint8Array(bits), 'stet file password')
}

/**
 * Encrypts a history file with a password, title and names included. Without
 * the password nobody can open it, and nobody can recover it either.
 */
export async function protectHistoryFile(
  file: Uint8Array,
  password: string,
): Promise<Uint8Array> {
  if ([...password].length < SHORTEST_PASSWORD) {
    throw new TrackerRefusalError('password_too_short')
  }
  const salt = globalThis.crypto.getRandomValues(new Uint8Array(16))
  const sealer = await sealerFor(password, salt, ROUNDS)
  const protection: z.infer<typeof protectionSchema> = {
    format: FORMAT,
    formatVersion: 1,
    password: { method: 'pbkdf2-sha256', rounds: ROUNDS, salt: toBase64(salt) },
  }
  return zipSync(
    {
      'README.txt': strToU8(
        [
          'This file holds a document and its history, protected by a password.',
          'Open it with an app that reads .stet files, and ask whoever sent it',
          'for the password.',
          '',
        ].join('\r\n'),
      ),
      [PROTECTION]: strToU8(`${JSON.stringify(protection, null, 2)}\n`),
      [PROTECTED]: [await sealer.seal(file, PLACE), { level: 0 }],
    },
    { mtime: new Date(1980, 0, 1) },
  )
}

/** The history file inside a protected one. */
export async function openProtected(
  about: Uint8Array,
  sealed: Uint8Array | undefined,
  password: string | undefined,
): Promise<Uint8Array> {
  let value: unknown
  try {
    value = JSON.parse(strFromU8(about))
  } catch {
    throw invalid()
  }
  const head = headSchema.safeParse(value)
  if (head.success && head.data.formatVersion > 1) {
    throw new TrackerRefusalError('newer_history_file')
  }
  const parsed = protectionSchema.safeParse(value)
  const salt = parsed.success && fromBase64(parsed.data.password.salt)
  if (!parsed.success || !salt || !sealed) throw invalid()
  if (password === undefined) throw new TrackerRefusalError('password_needed')
  const { rounds } = parsed.data.password
  const sealer = await sealerFor(password, salt, rounds)
  const file = await sealer.open(sealed, PLACE)
  if (!file) throw new TrackerRefusalError('wrong_password')
  return file
}
