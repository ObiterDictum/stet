import { z } from 'zod'

import { TrackerRefusalError } from './errors'
import { damaged, encodeRecord, type LibraryFiles } from './library-files'
import { readRecoveryCode } from './recovery-code'
import {
  createNamer,
  createSealer,
  deriveKey,
  fromBase64,
  isSealed,
  newKey,
  toBase64,
} from './seal'

/**
 * Where a computer keeps the keys to its libraries, so that they open for the
 * person signed in to it. See `findComputerKeys` in `stet/node`.
 */
export interface ComputerKeys {
  /** `null` if there is none, or it can no longer be read. */
  read(libraryId: string): Promise<Uint8Array | null>
  keep(libraryId: string, key: Uint8Array): Promise<void>
  forget(libraryId: string): Promise<void>
}

export type OpenFilesOptions = {
  /** Without it, an encrypted library needs its recovery code every time. */
  readonly computerKeys?: ComputerKeys | null
  /** For a library that this computer has no key to. */
  readonly recoveryCode?: string
}

export interface LibraryEncryption {
  isEncrypted(): Promise<boolean>
  /**
   * Encrypts everything in the library, and all that is added from now on. A
   * recovery code is required, as a library with a single key is one accident
   * away from being lost. Make sure that the person has kept it first.
   */
  encrypt(input: { readonly recoveryCode: string }): Promise<void>
  /** Whether a code opens the library, for checking that it was kept. */
  checkRecoveryCode(code: string): Promise<boolean>
  /** The old code no longer opens this library, but still opens copies of it. */
  replaceRecoveryCode(code: string): Promise<void>
  /**
   * A key with which an app can encrypt what it keeps outside the library, such
   * as unsaved work. `null` if the library is not encrypted.
   */
  keyFor(purpose: string): Promise<Uint8Array | null>
}

const LIBRARY = 'library.json'
const ENCRYPTION = 'encryption.json'
const FORMAT = 'stet-library'
const PLAIN_VERSION = 1
const ENCRYPTED_VERSION = 2
/** Holds confirmations or records of sending, which 2 has no place for. */
const CONFIRMED_VERSION = 3
const CODE = 'recovery-code'
const CONTENT = /^(.*\/content\/)([^/]+)$/

const librarySchema = z.object({
  format: z.literal(FORMAT),
  formatVersion: z.number().int().positive(),
  /** Whether nothing is left from before the library was encrypted. */
  isFullyEncrypted: z.boolean().optional(),
})
const encryptionSchema = z.object({
  libraryId: z.string().regex(/^[0-9a-f-]{36}$/),
  /** Nothing, encrypted. Shows whether a key is the right one. */
  check: z.string().max(1_000),
  /** The key, encrypted once for each way of getting it back. */
  waysIn: z.array(
    z.looseObject({
      kind: z.string().min(1).max(100),
      createdAt: z.string().max(100),
      key: z.string().max(10_000),
    }),
  ),
})
type EncryptionRecord = z.infer<typeof encryptionSchema>

const NOTHING = new Uint8Array()
const keyPlace = (libraryId: string) => `key of ${libraryId}`

async function codeSealer(code: string) {
  const secret = await readRecoveryCode(code)
  if (!secret) throw new TrackerRefusalError('wrong_recovery_code')
  return createSealer(new TextEncoder().encode(secret), 'stet recovery code')
}

async function wayInByCode(code: string, libraryId: string, key: Uint8Array) {
  const sealer = await codeSealer(code)
  return {
    kind: CODE,
    createdAt: new Date().toISOString(),
    key: toBase64(await sealer.seal(key, keyPlace(libraryId))),
  }
}

async function keyByCode(
  code: string,
  { libraryId, waysIn }: EncryptionRecord,
): Promise<Uint8Array> {
  const sealer = await codeSealer(code)
  for (const way of waysIn) {
    const sealed = way.kind === CODE ? fromBase64(way.key) : null
    const key = sealed && (await sealer.open(sealed, keyPlace(libraryId)))
    if (key) return key
  }
  throw new TrackerRefusalError('wrong_recovery_code')
}

type Lock = {
  readonly key: Uint8Array
  seal(path: string, content: Uint8Array): Promise<Uint8Array>
  open(path: string, sealed: Uint8Array): Promise<Uint8Array>
  /** Content is named by its hash, which would show whose copy it is. */
  nameOf(path: string): Promise<string>
}

async function createLock(key: Uint8Array): Promise<Lock> {
  const sealer = await createSealer(key, 'stet library files')
  const hide = await createNamer(key, 'stet library content names')
  return {
    key,
    seal: async (path, content) => sealer.seal(content, path),
    async open(path, sealed) {
      const content = await sealer.open(sealed, path)
      if (!content) throw damaged(path)
      return content
    },
    async nameOf(path) {
      const [, folder, name] = CONTENT.exec(path) ?? []
      return folder && name ? folder + (await hide(name)) : path
    },
  }
}

/**
 * The files of a library, encrypted if it is. Another app may encrypt the
 * library while this one has it open, so this never takes it as settled that
 * it is not.
 */
export async function openLibraryFiles(
  kept: LibraryFiles,
  options: OpenFilesOptions,
): Promise<{
  readonly files: LibraryFiles
  readonly encryption: LibraryEncryption
  getKey(): Promise<Uint8Array | null>
  /** Has an older Stet say that it is too old, not that files are damaged. */
  requireNewer(): Promise<void>
}> {
  const computerKeys = options.computerKeys ?? null
  let lock: Lock | null = null

  async function readRecord<T>(path: string, schema: z.ZodType<T>) {
    const content = await kept.read(path)
    if (!content) return null
    try {
      return schema.parse(JSON.parse(new TextDecoder().decode(content)))
    } catch {
      throw damaged(path)
    }
  }
  const readAbout = async () => readRecord(LIBRARY, librarySchema)
  const readEncryption = async () => readRecord(ENCRYPTION, encryptionSchema)
  const isFullyEncrypted = async () =>
    (await readAbout())?.isFullyEncrypted === true

  async function isRightKey(record: EncryptionRecord, key: Uint8Array) {
    const check = fromBase64(record.check)
    const sealer = await createSealer(key, 'stet key check')
    return check !== null && (await sealer.open(check, ENCRYPTION)) !== null
  }

  async function getLock(record: EncryptionRecord): Promise<Lock> {
    const { libraryId } = record
    const own = await computerKeys?.read(libraryId)
    if (own && (await isRightKey(record, own))) return createLock(own)
    if (options.recoveryCode === undefined) {
      throw new TrackerRefusalError('library_locked')
    }
    const key = await keyByCode(options.recoveryCode, record)
    if (!(await isRightKey(record, key))) throw damaged(ENCRYPTION)
    await computerKeys?.keep(libraryId, key)
    return createLock(key)
  }

  let getting: Promise<Lock> | null = null

  /** Finds the lock, if the library has been given one by now. */
  async function findLock(): Promise<Lock | null> {
    if (lock) return lock
    const record = await readEncryption()
    if (!record) return null
    // Asking the computer for a key is slow, so everyone waits for one answer.
    getting ??= getLock(record).finally(() => {
      getting = null
    })
    lock = await getting
    return lock
  }

  /**
   * Opens what was read. Something from before the library was encrypted is
   * still to be expected until all of it has been, but not after that.
   */
  async function read(
    path: string,
    isRetry = false,
  ): Promise<Uint8Array | null> {
    const found = await findLock()
    const name = found ? await found.nameOf(path) : path
    let content = await kept.read(name)
    if (found && !content && name !== path) content = await kept.read(path)
    if (found && content && isSealed(content)) return found.open(path, content)
    if (!found) {
      const wasEncrypted =
        content === null || isSealed(content)
          ? (await readEncryption()) !== null
          : false
      return wasEncrypted ? read(path) : content
    }
    if (content && !(await isFullyEncrypted())) return content
    if (!content && name === path) return null
    // It may have been encrypted between looking and asking.
    if (!isRetry) return read(path, true)
    if (content) throw damaged(path)
    return null
  }

  /** Encrypts one file in place, if it is not encrypted yet. */
  async function convert(path: string, { seal, nameOf }: Lock) {
    const content = await kept.read(path)
    if (!content || isSealed(content)) return
    const name = await nameOf(path)
    const sealed = await seal(path, content)
    if (name === path) {
      await kept.replace(path, sealed)
    } else {
      await kept.create(name, sealed)
      await kept.remove(path)
    }
  }

  async function write(
    path: string,
    content: Uint8Array,
    put: (name: string, content: Uint8Array) => Promise<boolean>,
  ): Promise<boolean> {
    const found = await findLock()
    if (found) {
      return put(await found.nameOf(path), await found.seal(path, content))
    }
    const isPut = await put(path, content)
    // If the library was encrypted meanwhile, this may have been missed. If it
    // is encrypted from here on, it will not be.
    const late = await findLock()
    if (isPut && late) await convert(path, late)
    return isPut
  }

  const files: LibraryFiles = {
    read: async (path) => read(path),
    list: async (folder) => kept.list(folder),
    remove: async (path) => kept.remove(path),
    create: async (path, content) =>
      write(path, content, async (name, bytes) => kept.create(name, bytes)),
    async replace(path, content) {
      await write(path, content, async (name, bytes) => {
        await kept.replace(name, bytes)
        return true
      })
    },
  }

  async function recordProgress(isDone: boolean) {
    await kept.replace(
      LIBRARY,
      encodeRecord({
        format: FORMAT,
        formatVersion: Math.max(
          (await readAbout())?.formatVersion ?? 0,
          ENCRYPTED_VERSION,
        ),
        isFullyEncrypted: isDone,
      }),
    )
  }

  /** Encrypts what was there before. Can be stopped and done again. */
  async function convertAll(found: Lock) {
    await recordProgress(false)
    await convert('person.json', found)
    for (const name of await kept.list('people')) {
      await convert(`people/${name}`, found)
    }
    for (const document of await kept.list('documents')) {
      const home = `documents/${document}`
      const isThere = async () =>
        (await kept.read(`${home}/versions/1.json`)) !== null
      const wasThere = await isThere()
      for (const name of await kept.list(home)) {
        const path = `${home}/${name}`
        if (name.endsWith('.json')) await convert(path, found)
        else if (name.endsWith('.part')) await clearPart(path)
        else {
          for (const inside of await kept.list(path)) {
            if (inside.endsWith('.part')) await clearPart(`${path}/${inside}`)
            else await convert(`${path}/${inside}`, found)
          }
        }
      }
      // Someone removed it meanwhile, and part of it was just put back.
      if (wasThere && !(await isThere())) await kept.remove(home)
    }
    for (const name of await kept.list('removed')) {
      await kept.remove(`removed/${name}`)
    }
    await recordProgress(true)
  }

  /** What a program that stopped halfway through writing left behind. */
  async function clearPart(path: string) {
    const content = await kept.read(path)
    if (content && !isSealed(content)) await kept.remove(path)
  }

  async function requireLock() {
    const found = await findLock()
    const record = await readEncryption()
    if (!found || !record) {
      throw new Error('The library is not encrypted.')
    }
    return { found, record }
  }

  await kept.create(
    LIBRARY,
    encodeRecord({ format: FORMAT, formatVersion: PLAIN_VERSION }),
  )
  const about = await readAbout()
  if ((about?.formatVersion ?? 0) > CONFIRMED_VERSION) {
    throw new TrackerRefusalError('newer_library')
  }
  const found = await findLock()
  // Without its keys an encrypted library must not pass for an empty one.
  if (
    !found &&
    (about?.formatVersion === ENCRYPTED_VERSION ||
      about?.isFullyEncrypted !== undefined)
  ) {
    throw damaged(ENCRYPTION)
  }
  if (found && !about?.isFullyEncrypted) await convertAll(found)

  const encryption: LibraryEncryption = {
    isEncrypted: async () => (await readEncryption()) !== null,

    async encrypt({ recoveryCode }) {
      if (await readEncryption()) {
        throw new TrackerRefusalError('already_encrypted')
      }
      const libraryId = globalThis.crypto.randomUUID()
      const key = newKey()
      const checker = await createSealer(key, 'stet key check')
      const record: EncryptionRecord = {
        libraryId,
        check: toBase64(await checker.seal(NOTHING, ENCRYPTION)),
        waysIn: [await wayInByCode(recoveryCode, libraryId, key)],
      }
      if (computerKeys) {
        await computerKeys.keep(libraryId, key)
        const keptKey = await computerKeys.read(libraryId)
        if (!keptKey || !(await isRightKey(record, keptKey))) {
          throw new Error('This computer did not keep the key to the library.')
        }
      }
      // From this file on, the library is encrypted for every app.
      if (!(await kept.create(ENCRYPTION, encodeRecord(record)))) {
        await computerKeys?.forget(libraryId)
        throw new TrackerRefusalError('already_encrypted')
      }
      lock = await createLock(key)
      await convertAll(lock)
    },

    async checkRecoveryCode(code) {
      const { record } = await requireLock()
      try {
        await keyByCode(code, record)
        return true
      } catch (error) {
        if (
          error instanceof TrackerRefusalError &&
          error.code === 'wrong_recovery_code'
        ) {
          return false
        }
        throw error
      }
    },

    async replaceRecoveryCode(code) {
      const { found: open, record } = await requireLock()
      const others = record.waysIn.filter(({ kind }) => kind !== CODE)
      const way = await wayInByCode(code, record.libraryId, open.key)
      await kept.replace(
        ENCRYPTION,
        encodeRecord({ ...record, waysIn: [...others, way] }),
      )
    },

    async keyFor(purpose) {
      const open = await findLock()
      return open && deriveKey(open.key, `stet app: ${purpose}`)
    },
  }
  return {
    files,
    encryption,
    getKey: async () => (await findLock())?.key ?? null,
    async requireNewer() {
      const current = await readAbout()
      if (!current || current.formatVersion >= CONFIRMED_VERSION) return
      await kept.replace(
        LIBRARY,
        encodeRecord({ ...current, formatVersion: CONFIRMED_VERSION }),
      )
    },
  }
}
