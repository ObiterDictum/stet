# The library, version 1

A library is where documents and their histories live. Every app that works with
a document uses the same one, so that the document has one history whichever app
it is opened in.

There may be several libraries: one on a person's own computer, and others on a
server that somebody runs for them. To an app they are all a `DocumentLibrary`.
To move a document from one to another, or to somebody else, use a
[history file](history-file.md).

```ts
import { createHistoryTracker, openLibrary } from 'stet'
import { docxFormat } from 'stet/docx'
import { createFolderFiles, defaultLibraryFolder } from 'stet/node'

const library = await openLibrary(createFolderFiles(defaultLibraryFolder()))
const tracker = createHistoryTracker(library.store, {
  ...library,
  format: docxFormat,
})
```

## What a library does

| Member                          | What it does                                                 |
| ------------------------------- | ------------------------------------------------------------ |
| `store`, `milestones`, `drafts` | What `createHistoryTracker` needs                            |
| `listDocuments()`               | Every document, and where anything unreadable is             |
| `findDocument(documentId)`      | One of them, or `null`                                       |
| `describeDocument(document)`    | Sets the title and file extension of a saved document        |
| `removeDocument(documentId)`    | Forgets a document and all its versions                      |
| `addHistory(history)`           | Adds a document with its history; `document_exists` if there |
| `currentPerson()`               | Who is using it, or `null`                                   |

Whoever `currentPerson` names is the author of a version saved without one.

Apps do not wait for each other. Of two that save at once, one succeeds and the
other gets `stale_base_version`, as when it had been out of date all along.

## On a server

A server can offer a library by implementing `DocumentLibrary` over its own
database and API. Stet has no server and no client for one. Besides the above, a
hosted library has to:

- decide who may see and change each document, and answer `document_not_found`
  for one that a person may not see;
- take the author from the person's account, not from what an app sends;
- make checking for the latest version and adding the next one a single step;
- never change or renumber a saved version, and record all of `VersionMeta`,
  including `leftOutBefore` and unknown `lineage` fields, as they are part of what
  receipts cover;
- decide how long to keep things, and keep backups.

[`test/library-rules.ts`](../test/library-rules.ts) holds the tests that every
library has to pass, whatever it is built on.

## On this computer

The folder is `STET_LIBRARY` if that is set, or `.stet` in the user's home. Only
that user can open it. It is not encrypted.

```
library.json                    {"format": "stet-library", "formatVersion": 1}
person.json                     {"id": …, "name": …}
documents/<key>/document.json   {"documentId": …, "title": …, "fileExtension": …}
documents/<key>/versions/1.json what is recorded about a version
documents/<key>/content/<hash>  the document as saved, named by its SHA-256
documents/<key>/milestones/1.json
documents/<key>/draft.json      if it is a separate draft of another
```

- `<key>` is the first 32 hex digits of the SHA-256 of the document's id. Ids can
  come from somebody else's file, so none is used as a path.
- The records have the same fields as in a [history file](history-file.md).
- Versions and milestones are numbered from 1 with none missing.
- A document is there once `versions/1.json` is. Content is written before the
  record that names it. Anything without a first version was never finished.
- A numbered record is added whole, and only if nobody else added it first. That
  is what decides which of two apps saved the next version. It is never changed.

To use another kind of storage in the same layout, implement `LibraryFiles`: five
operations, of which `create` must be atomic.

A folder shared through a syncing service is not safe to use as a library: two
computers can both add version 5 before either sees the other's. Use a hosted
library to share one.
