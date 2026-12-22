#!/usr/bin/env bun
/**
 * Keeps Stet usable anywhere: only the Word reader may use a Word package, only
 * the React entry may use React, only the Node entry may use Node, and the rest
 * must not lean on any of them, or on any one document format.
 */
import { Glob } from 'bun'
import { readFileSync } from 'node:fs'
import path from 'node:path'

const ALLOWED = new Map([
  ['src/formats/docx/', new Set(['@scribo/ooxml'])],
  ['src/react/', new Set(['react'])],
  [
    'src/node/',
    new Set(['node:child_process', 'node:fs/promises', 'node:os', 'node:path']),
  ],
])
const EVERYWHERE = new Set(['fflate', 'zod'])
const IMPORT = /(?:from\s+|import\s*\(\s*|import\s+)['"]([^'"]+)['"]/g

const violations = []
let checked = 0
for (const file of new Glob('src/**/*.ts').scanSync('.')) {
  if (file.endsWith('.test.ts')) continue
  checked += 1
  const area = [...ALLOWED.keys()].find((prefix) => file.startsWith(prefix))
  const text = readFileSync(file, 'utf8')
  for (const [, name] of text.matchAll(IMPORT)) {
    if (name.startsWith('.')) {
      const target = path.posix.join(path.posix.dirname(file), name)
      const crosses = [...ALLOWED.keys(), 'src/formats/'].some(
        (prefix) => `${target}/`.startsWith(prefix) && !file.startsWith(prefix),
      )
      if (crosses) violations.push(`${file} must not import ${name}`)
    } else if (!EVERYWHERE.has(name) && !ALLOWED.get(area)?.has(name)) {
      violations.push(`${file} must not import ${name}`)
    }
  }
}
if (violations.length > 0) {
  console.error(violations.join('\n'))
  process.exit(1)
}
console.log(`no import crosses a boundary in ${checked} source files`)
