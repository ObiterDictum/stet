/** Starts everything that is encrypted. The last character is the version. */
const MARK = new TextEncoder().encode('STETENC1')
const NONCE_LENGTH = 12
export const KEY_LENGTH = 32

const utf8 = (text: string) => new TextEncoder().encode(text)

/** Web Crypto wants bytes that are known not to be shared between threads. */
const own = (bytes: Uint8Array) => new Uint8Array(bytes)

export const newKey = () =>
  globalThis.crypto.getRandomValues(new Uint8Array(KEY_LENGTH))

export function isSealed(content: Uint8Array): boolean {
  return MARK.every((byte, index) => content[index] === byte)
}

/** A key for one purpose, from which no other can be worked out. */
export async function deriveKey(
  secret: Uint8Array,
  purpose: string,
): Promise<Uint8Array<ArrayBuffer>> {
  const { subtle } = globalThis.crypto
  const from = await subtle.importKey('raw', own(secret), 'HKDF', false, [
    'deriveBits',
  ])
  const bits = await subtle.deriveBits(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: new Uint8Array(),
      info: utf8(purpose),
    },
    from,
    KEY_LENGTH * 8,
  )
  return new Uint8Array(bits)
}

export type Sealer = {
  /** `place` has to be the same to open it, so that none can be swapped. */
  seal(content: Uint8Array, place: string): Promise<Uint8Array>
  /** `null` if it was altered, moved, or sealed with another key. */
  open(sealed: Uint8Array, place: string): Promise<Uint8Array | null>
}

/** AES-256-GCM with a new random nonce each time. */
export async function createSealer(
  secret: Uint8Array,
  purpose: string,
): Promise<Sealer> {
  const { subtle } = globalThis.crypto
  const key = await subtle.importKey(
    'raw',
    await deriveKey(secret, purpose),
    'AES-GCM',
    false,
    ['encrypt', 'decrypt'],
  )
  const settings = (iv: Uint8Array<ArrayBuffer>, place: string) => ({
    name: 'AES-GCM',
    iv,
    additionalData: utf8(place),
  })
  return {
    async seal(content, place) {
      const nonce = globalThis.crypto.getRandomValues(
        new Uint8Array(NONCE_LENGTH),
      )
      const encrypted = await subtle.encrypt(
        settings(nonce, place),
        key,
        own(content),
      )
      const sealed = new Uint8Array(
        MARK.length + NONCE_LENGTH + encrypted.byteLength,
      )
      sealed.set(MARK)
      sealed.set(nonce, MARK.length)
      sealed.set(new Uint8Array(encrypted), MARK.length + NONCE_LENGTH)
      return sealed
    },
    async open(sealed, place) {
      if (!isSealed(sealed)) return null
      const start = MARK.length + NONCE_LENGTH
      try {
        return new Uint8Array(
          await subtle.decrypt(
            settings(own(sealed.subarray(MARK.length, start)), place),
            key,
            own(sealed.subarray(start)),
          ),
        )
      } catch {
        return null
      }
    },
  }
}

/** Names that say nothing about what they name without the key. */
export async function createNamer(
  secret: Uint8Array,
  purpose: string,
): Promise<(name: string) => Promise<string>> {
  const { subtle } = globalThis.crypto
  const key = await subtle.importKey(
    'raw',
    await deriveKey(secret, purpose),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  )
  return async (name) => {
    const signature = new Uint8Array(await subtle.sign('HMAC', key, utf8(name)))
    return [...signature]
      .map((byte) => byte.toString(16).padStart(2, '0'))
      .join('')
  }
}

export function toBase64(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes))
}

export function fromBase64(text: string): Uint8Array | null {
  try {
    return Uint8Array.from(atob(text), (character) => character.charCodeAt(0))
  } catch {
    return null
  }
}
