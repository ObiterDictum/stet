#!/usr/bin/env bun
import { execFileSync } from 'node:child_process'
import { readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const SELF = 'scripts/check-private-paths.mjs'

// Public checkouts must not carry machine-local absolute paths or references
// to private workspaces and internal provenance. Machine-local `file://` URLs
// are covered by the home-directory path checks.
export const CHECKS = [
  {
    name: 'POSIX home directory path',
    pattern: /(?<![\w.-])\/(?:home|Users)\/[A-Za-z0-9._-]+\//,
  },
  {
    name: 'Windows user directory path',
    pattern: /[A-Za-z]:\\Users\\[^\\\s]+\\/,
  },
  {
    name: 'internal workspace path',
    pattern: /\bObiterDictum[\\/](?:internal|backend|sources)\b/,
  },
  {
    name: 'private corpus or inference reference',
    pattern: /\b(?:obiter-corpus|rampart)\b/i,
  },
]

const MAX_FILE_BYTES = 5 * 1024 * 1024

export function trackedFiles(root) {
  const output = execFileSync(
    'git',
    ['ls-files', '-z', '--cached', '--others', '--exclude-standard'],
    { cwd: root, encoding: 'utf8' },
  )
  return [...new Set(output.split('\0').filter(Boolean))].sort()
}

export function findViolations({ root, files }) {
  const violations = []
  for (const file of files) {
    // The checker's own source contains the patterns it searches for.
    if (file === SELF) continue
    const absolute = path.join(root, file)
    const stats = statSync(absolute, { throwIfNoEntry: false })
    if (!stats?.isFile()) continue
    if (stats.size > MAX_FILE_BYTES) continue
    const buffer = readFileSync(absolute)
    if (buffer.includes(0)) continue
    const lines = buffer.toString('utf8').split('\n')
    for (const { name, pattern } of CHECKS) {
      lines.forEach((line, index) => {
        if (pattern.test(line)) {
          violations.push(`${file}:${index + 1}: ${name}`)
        }
      })
    }
  }
  return violations
}

function main() {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
  const files = trackedFiles(root)
  const violations = findViolations({ root, files })
  if (violations.length > 0) {
    for (const violation of violations) console.error(violation)
    console.error(
      `\n${violations.length} private path or reference(s) found in the working tree.`,
    )
    process.exit(1)
  }
  console.log(`no private paths or references in ${files.length} checked files`)
}

const entry = process.argv[1]
  ? pathToFileURL(path.resolve(process.argv[1])).href
  : ''
if (import.meta.url === entry) main()
