import { z } from 'zod'

import {
  createConfirmationKey,
  createConfirmer,
  type CheckedConfirmations,
  type ConfirmationKey,
  type Confirmer,
} from './confirmations'
import { sha256Hex } from './hash'
import { damaged, encodeRecord, type LibraryFiles } from './library-files'
import type { Milestone } from './schema'
import type { VersionMeta } from './storage'

/** Whoever is using a library, to be named as the author of what they save. */
export type Person = {
  /** Stays the same when the name changes. */
  readonly id: string
  readonly name: string
}

/** Someone whose key has been seen on a document added to the library. */
export type KnownPerson = {
  readonly key: string
  /** What they called themselves then. Nobody has checked it. */
  readonly name: string
  readonly firstSeenAt: string
  /** Whether it is a key of whoever uses this library, now or before. */
  readonly isYou: boolean
}

const PERSON = 'person.json'
const KEY = 'confirmation-key.json'
export const NOBODY: Person = { id: 'local-user', name: 'Local user' }

const personSchema = z
  .object({
    id: z.string().min(1).max(255),
    name: z.string().trim().min(1).max(1_000),
  })
  .strict()
const keySchema = z.object({
  key: z.string().max(10_100),
  privateKey: z.string().max(20_000),
  createdAt: z.string().max(100),
})
type KeptKey = z.infer<typeof keySchema>
const knownSchema = z.object({
  key: z.string().max(10_100),
  name: z.string().max(1_000),
  firstSeenAt: z.string().max(100),
  isYou: z.boolean(),
})

type IdentitySource = {
  currentPerson(): Promise<Person | null>
  listPeople(): Promise<readonly KnownPerson[]>
  readKey(): Promise<KeptKey | null>
}

/** Who uses a library, the key they confirm with, and whose keys it has seen. */
export function createIdentity(options: {
  readonly files: LibraryFiles
  readonly now: () => string
  isEncrypted(): Promise<boolean>
  /** Called before anything is kept that an older Stet cannot read. */
  beforeConfirming(): Promise<void>
}) {
  const { files, now } = options

  async function read<T>(path: string, schema: z.ZodType<T>) {
    const content = await files.read(path)
    if (!content) return null
    try {
      return schema.parse(JSON.parse(new TextDecoder().decode(content)))
    } catch {
      throw damaged(path)
    }
  }

  const currentPerson = async (): Promise<Person | null> =>
    read(PERSON, personSchema)

  let confirmer: Promise<Confirmer> | null = null

  async function openConfirmer(): Promise<Confirmer> {
    let kept: ConfirmationKey | null = await read(KEY, keySchema)
    if (!kept) {
      await options.beforeConfirming()
      // Another app may make one at the same time. The first one kept counts.
      await files.create(
        KEY,
        encodeRecord({ ...(await createConfirmationKey()), createdAt: now() }),
      )
      kept = await read(KEY, keySchema)
    }
    const opened = kept && (await createConfirmer(kept))
    if (!opened) throw damaged(KEY)
    return opened
  }

  /** A key that anyone could copy confirms nothing, so it takes encryption. */
  async function getConfirmer(): Promise<Confirmer | null> {
    if (!confirmer && !(await options.isEncrypted())) return null
    confirmer ??= openConfirmer().catch((error: unknown) => {
      confirmer = null
      throw error
    })
    return confirmer
  }

  const pathOf = async (key: string) =>
    `people/${(await sha256Hex(new TextEncoder().encode(key))).slice(0, 32)}.json`

  async function meet(person: KnownPerson) {
    const path = await pathOf(person.key)
    if (person.isYou) await files.replace(path, encodeRecord(person))
    else await files.create(path, encodeRecord(person))
  }

  async function listPeople(): Promise<readonly KnownPerson[]> {
    const own = await read(KEY, keySchema)
    const you = await currentPerson()
    const people: KnownPerson[] = own
      ? [
          {
            key: own.key,
            name: (you ?? NOBODY).name,
            firstSeenAt: own.createdAt,
            isYou: true,
          },
        ]
      : []
    for (const name of await files.list('people')) {
      if (!name.endsWith('.json')) continue
      const person = await read(`people/${name}`, knownSchema)
      if (person && person.key !== own?.key) people.push(person)
    }
    return people
  }

  return {
    currentPerson,
    listPeople,

    async setPersonName(name: string): Promise<Person> {
      const { id } = (await currentPerson()) ?? {
        id: `person_${globalThis.crypto.randomUUID()}`,
      }
      const person = personSchema.parse({ id, name })
      await files.replace(PERSON, encodeRecord(person))
      return person
    },

    /** Only what someone saves in their own name is theirs to confirm. */
    async confirmerFor(author: {
      readonly authorId: string
      readonly authorName: string
    }): Promise<Confirmer | null> {
      const { id, name } = (await currentPerson()) ?? NOBODY
      return author.authorId === id && author.authorName === name
        ? getConfirmer()
        : null
    },

    /** Remembers whose keys these were, to recognise them another time. */
    async meetAll(
      { versions, milestones }: CheckedConfirmations,
      metas: readonly VersionMeta[],
      marks: readonly Milestone[],
    ) {
      const names = new Map<string, string>()
      const note = (
        state: CheckedConfirmations['milestones'][number] | undefined,
        name: string,
      ) => {
        if (state?.state === 'confirmed' && !names.has(state.key)) {
          names.set(state.key, name)
        }
      }
      metas.forEach((meta) =>
        note(versions.get(meta.versionId), meta.authorName),
      )
      marks.forEach((mark, index) => note(milestones[index], mark.authorName))
      for (const [key, name] of names) {
        await meet({ key, name, firstSeenAt: now(), isYou: false })
      }
    },

    /** Carries on as whoever used another library, such as a backup. */
    async takeOver(other: IdentitySource) {
      // The documents matter more than whatever of this cannot be read.
      const person = await other.currentPerson().catch(() => null)
      if (person && !(await currentPerson())) {
        await files.replace(PERSON, encodeRecord(person))
      }
      const key = await other.readKey().catch(() => null)
      if (key) {
        await options.beforeConfirming()
        await files.create(KEY, encodeRecord(key))
      }
      // One this library does not confirm with is still known to be theirs.
      const people = await other.listPeople().catch(() => [])
      for (const known of people) await meet(known)
    },

    readKey: async () => read(KEY, keySchema),
  }
}
export type Identity = ReturnType<typeof createIdentity>

const identities = new WeakMap<object, Identity>()

export function keepIdentity(library: object, identity: Identity) {
  identities.set(library, identity)
}

/** Kept apart from the library, as it gives away the private key. */
export function identityOf(library: object): Identity {
  const identity = identities.get(library)
  if (!identity) throw new Error('This library was not opened by Stet.')
  return identity
}
