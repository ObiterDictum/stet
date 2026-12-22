import { sha256Hex } from './hash'

/** No I, L, O or U, which are easily misread. */
const LETTERS = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'
const SECRET_LENGTH = 26
const PASSWORD_SECRET_LENGTH = 14
const CHECK_LENGTH = 2

async function checkLetters(secret: string): Promise<string> {
  const digest = await sha256Hex(new TextEncoder().encode(secret))
  return [0, 2]
    .map((at) => LETTERS[parseInt(digest.slice(at, at + 2), 16) % 32]!)
    .join('')
}

async function createCode(secretLength: number): Promise<string> {
  const random = globalThis.crypto.getRandomValues(new Uint8Array(secretLength))
  const secret = [...random].map((byte) => LETTERS[byte % 32]!).join('')
  const code = secret + (await checkLetters(secret))
  return code.match(/.{4}/g)!.join('-')
}

/**
 * A new code of 130 random bits, in seven groups of four. It is too long to
 * guess, so it needs none of the slowing down that a password does.
 */
export async function createRecoveryCode(): Promise<string> {
  return createCode(SECRET_LENGTH)
}

/**
 * A password for a file, of 70 random bits in four groups of four, to be read
 * out over the phone. It relies on being slow to try.
 */
export async function createFilePassword(): Promise<string> {
  return createCode(PASSWORD_SECRET_LENGTH)
}

async function readCode(
  code: string,
  secretLength: number,
): Promise<string | null> {
  const letters = code
    .toUpperCase()
    .replace(/[\s-]/g, '')
    .replace(/O/g, '0')
    .replace(/[IL]/g, '1')
  if (letters.length !== secretLength + CHECK_LENGTH) return null
  if ([...letters].some((letter) => !LETTERS.includes(letter))) return null
  const secret = letters.slice(0, secretLength)
  return letters.slice(secretLength) === (await checkLetters(secret))
    ? secret
    : null
}

/** The letters that count, or `null` if it was mistyped. */
export async function readRecoveryCode(code: string): Promise<string | null> {
  return readCode(code, SECRET_LENGTH)
}

/** The same however it is typed, if it is one that Stet made. */
export async function readFilePassword(password: string): Promise<string> {
  return (
    (await readCode(password, PASSWORD_SECRET_LENGTH)) ??
    password.normalize('NFC')
  )
}

/** Whether a code could be right, before trying it on a library. */
export async function isWellFormedRecoveryCode(code: string): Promise<boolean> {
  return (await readRecoveryCode(code)) !== null
}
