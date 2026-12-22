import { sha256Hex } from './hash'

/** No I, L, O or U, which are easily misread. */
const LETTERS = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'
const SECRET_LENGTH = 26
const CHECK_LENGTH = 2

async function checkLetters(secret: string): Promise<string> {
  const digest = await sha256Hex(new TextEncoder().encode(secret))
  return [0, 2]
    .map((at) => LETTERS[parseInt(digest.slice(at, at + 2), 16) % 32]!)
    .join('')
}

/**
 * A new code of 130 random bits, in seven groups of four. It is too long to
 * guess, so it needs none of the slowing down that a password does.
 */
export async function createRecoveryCode(): Promise<string> {
  const random = globalThis.crypto.getRandomValues(
    new Uint8Array(SECRET_LENGTH),
  )
  const secret = [...random].map((byte) => LETTERS[byte % 32]!).join('')
  const code = secret + (await checkLetters(secret))
  return code.match(/.{4}/g)!.join('-')
}

/** The letters that count, or `null` if it was mistyped. */
export async function readRecoveryCode(code: string): Promise<string | null> {
  const letters = code
    .toUpperCase()
    .replace(/[\s-]/g, '')
    .replace(/O/g, '0')
    .replace(/[IL]/g, '1')
  if (letters.length !== SECRET_LENGTH + CHECK_LENGTH) return null
  if ([...letters].some((letter) => !LETTERS.includes(letter))) return null
  const secret = letters.slice(0, SECRET_LENGTH)
  return letters.slice(SECRET_LENGTH) === (await checkLetters(secret))
    ? secret
    : null
}

/** Whether a code could be right, before trying it on a library. */
export async function isWellFormedRecoveryCode(code: string): Promise<boolean> {
  return (await readRecoveryCode(code)) !== null
}
