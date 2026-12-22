import type { TrackedParagraph } from './model'

/** Typed at the start, and marked as a number so that "30 days" is not one. */
const TYPED_NUMBER =
  /^\s*(\d+(?:\.\d+)*[.)]|\([a-z]{1,4}\)|\d+(?:\.\d+)*(?=\t))\s+(?=\S)/iu

export type NumberedText = {
  readonly number?: string
  readonly rest: string
}

/** The number of a clause, automatic or typed, and its text without it. */
export function clauseNumber(paragraph: TrackedParagraph): NumberedText {
  const { label, text } = paragraph
  if (label !== undefined) return { number: label, rest: text }
  const typed = TYPED_NUMBER.exec(text)
  if (!typed) return { rest: text }
  return { number: typed[1]!, rest: text.slice(typed[0].length) }
}
