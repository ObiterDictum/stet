# Stet

**Stet** keeps the history of a document: every version, who made it, what
changed, and a way to check that none of it was altered afterwards. It works with the
files people already use, and belongs to no editor.

The name is the proofreader's mark for "let it stand".

## What it does

- **Versions.** Saving never replaces an earlier version, and going back to one
  adds a new version rather than removing those since.
- **Comparison.** What changed between any two versions, down to the word,
  including clauses that were moved or renumbered.
- **Authorship.** Which version, and whose change, each sentence came from.
- **Returned drafts.** What someone changed in the copy you sent them, including
  what they changed without tracking it.
- **Combining.** Two drafts worked on at the same time become one, and you choose
  wherever both changed the same words.
- **Milestones.** Name a version, or mark it final so that nothing follows it.
- **Receipts.** A short record of the history so far. Kept somewhere else, it
  shows later whether that history was rewritten.

Stet refuses rather than guesses. If it can't tell who wrote something, or a
file doesn't match its record, it says so.

## Using it

Stet isn't on npm yet, and its API may change before 1.0.

```ts
import { createHistoryTracker, createInMemoryVersionStore } from 'stet'
import { docxFormat } from 'stet/docx'

const tracker = createHistoryTracker(createInMemoryVersionStore(), {
  format: docxFormat,
})

const first = await tracker.saveVersion({
  documentId: 'lease',
  baseVersionId: null,
  bytes,
  reason: 'First draft',
  authorName: 'A. Smith',
})
```

A host supplies the storage by implementing `VersionStore`. The
[reference](docs/reference.md) covers that and the rest of the API.

| Import          | What it holds                            |
| --------------- | ---------------------------------------- |
| `stet`          | The tracker. No format, React or DOM.    |
| `stet/docx`     | Word documents: reading and combining    |
| `stet/markdown` | Markdown: reading                        |
| `stet/react`    | A hook for showing a history. No markup. |

Another kind of document needs only a `DocumentFormat`.

## Where it is going

1. An open format for storing a history on disk, so that it can be sent with a
   document and read by any program.
2. A command-line tool, and a connection for AI assistants (MCP).
3. An add-in for Microsoft Word.

## Working on Stet

Stet uses [Bun](https://bun.sh).

```sh
bun install
bun run check
bun run test
bun run build
```

See [CONTRIBUTING.md](CONTRIBUTING.md) and [SECURITY.md](SECURITY.md). Stet began
as part of [Scribo](https://github.com/ObiterDictum/scribo), a document editor,
and uses Scribo's Word package to read `.docx` files.

## Licence

[MIT](LICENSE). Copyright (c) 2026 Obiter Research.
