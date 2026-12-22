import { canonicalJson } from './canonical-json'
import { assertValidVersionChain } from './chain'
import { TrackerRefusalError } from './errors'
import { historyPositions, type HistoryPosition } from './receipts'
import type { Confirmation, Milestone } from './schema'
import { fromBase64, toBase64 } from './seal'
import type { VersionMeta } from './storage'

/**
 * Proof that whoever holds a private key saved a version or added a milestone,
 * and that nothing recorded up to then has changed. It does not show who that
 * is, or when it was: the name and the time are what they said.
 *
 * What is signed is the UTF-8 of `stet-version-v1`, a newline and the canonical
 * JSON of `{ documentId, versionId, position, historyDigest }`, or of
 * `stet-milestone-v1`, a newline and the canonical JSON of the milestone.
 */
const METHOD = 'ed25519'
const encoder = new TextEncoder()

const versionStatement = (
  documentId: string,
  { meta, position, digest }: HistoryPosition,
) =>
  encoder.encode(
    `stet-version-v1\n${canonicalJson({
      documentId,
      versionId: meta.versionId,
      position,
      historyDigest: digest,
    })}`,
  )

/** A milestone without its confirmation, which cannot cover itself. */
export function withoutConfirmation(milestone: Milestone): Milestone {
  const { confirmation: _, ...rest } = milestone
  return rest
}

const milestoneStatement = (milestone: Milestone) =>
  encoder.encode(
    `stet-milestone-v1\n${canonicalJson(withoutConfirmation(milestone))}`,
  )

export type ConfirmationKey = {
  /** What others see: the method, a colon, and the public key in base64. */
  readonly key: string
  /** PKCS #8, in base64. */
  readonly privateKey: string
}

export async function createConfirmationKey(): Promise<ConfirmationKey> {
  const { subtle } = globalThis.crypto
  const pair = (await subtle.generateKey('Ed25519', true, [
    'sign',
    'verify',
  ])) as CryptoKeyPair
  const [open, secret] = await Promise.all([
    subtle.exportKey('raw', pair.publicKey),
    subtle.exportKey('pkcs8', pair.privateKey),
  ])
  return {
    key: `${METHOD}:${toBase64(new Uint8Array(open))}`,
    privateKey: toBase64(new Uint8Array(secret)),
  }
}

export type Confirmer = {
  readonly key: string
  confirmVersion(
    documentId: string,
    position: HistoryPosition,
  ): Promise<Confirmation>
  confirmMilestone(milestone: Milestone): Promise<Confirmation>
}

/** `null` if the private key cannot be read. */
export async function createConfirmer({
  key,
  privateKey,
}: ConfirmationKey): Promise<Confirmer | null> {
  const { subtle } = globalThis.crypto
  const bytes = fromBase64(privateKey)
  const secret =
    bytes &&
    (await subtle
      .importKey('pkcs8', new Uint8Array(bytes), 'Ed25519', false, ['sign'])
      .catch(() => null))
  if (!secret) return null
  const confirm = async (
    statement: Uint8Array<ArrayBuffer>,
  ): Promise<Confirmation> => ({
    key,
    signature: toBase64(
      new Uint8Array(await subtle.sign('Ed25519', secret, statement)),
    ),
  })
  return {
    key,
    confirmVersion: async (documentId, position) =>
      confirm(versionStatement(documentId, position)),
    confirmMilestone: async (milestone) =>
      confirm(milestoneStatement(milestone)),
  }
}

/**
 * `confirmed` has been checked against the key given. `unknown` was made by a
 * method that this version of Stet does not know, so nothing can be said.
 */
export type ConfirmationState =
  | { readonly state: 'confirmed'; readonly key: string }
  | { readonly state: 'none' | 'unknown' }

async function check(
  confirmation: Confirmation | undefined,
  statement: Uint8Array<ArrayBuffer>,
): Promise<ConfirmationState | null> {
  if (!confirmation) return { state: 'none' }
  const { key, signature } = confirmation
  const [method, encoded = ''] = key.split(':')
  if (method !== METHOD) return { state: 'unknown' }
  const { subtle } = globalThis.crypto
  const open = fromBase64(encoded)
  const signed = fromBase64(signature)
  if (!open || !signed) return null
  try {
    const isRight = await subtle.verify(
      'Ed25519',
      await subtle.importKey('raw', new Uint8Array(open), 'Ed25519', false, [
        'verify',
      ]),
      new Uint8Array(signed),
      statement,
    )
    return isRight ? { state: 'confirmed', key } : null
  } catch {
    return null
  }
}

export type CheckedConfirmations = {
  /** By version id. */
  readonly versions: ReadonlyMap<string, ConfirmationState>
  /** In the order of the milestones. */
  readonly milestones: readonly ConfirmationState[]
}

/**
 * Checks every confirmation in a history. Refuses with `confirmation_mismatch`
 * if one does not fit what it is on, as something was then changed. One that was
 * taken away cannot be told from one that never was.
 */
export async function checkConfirmations(history: {
  readonly documentId: string
  readonly versions: readonly VersionMeta[]
  readonly milestones?: readonly Milestone[]
}): Promise<CheckedConfirmations> {
  const { documentId } = history
  const versions = new Map<string, ConfirmationState>()
  const refuse = (versionId: string) =>
    new TrackerRefusalError('confirmation_mismatch', undefined, { versionId })
  for (const position of await historyPositions(
    assertValidVersionChain(history.versions),
  )) {
    const { versionId, confirmation } = position.meta
    const state = await check(
      confirmation,
      versionStatement(documentId, position),
    )
    if (!state) throw refuse(versionId)
    versions.set(versionId, state)
  }
  const milestones: ConfirmationState[] = []
  for (const milestone of history.milestones ?? []) {
    const state = await check(
      milestone.confirmation,
      milestoneStatement(milestone),
    )
    if (!state) throw refuse(milestone.versionId)
    milestones.push(state)
  }
  return { versions, milestones }
}
