# The library, version 3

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
import {
  createFolderFiles,
  defaultLibraryFolder,
  findComputerKeys,
} from 'stet/node'

const library = await openLibrary(createFolderFiles(defaultLibraryFolder()), {
  computerKeys: await findComputerKeys(),
})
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
| `listPeople()`                  | Whose keys it has seen, and your own                         |
| `sent`                          | Who documents were sent to                                   |

Whoever `currentPerson` names is the author of a version saved without one.

### Confirming what you save

An encrypted library has a private key for whoever uses it, made when it is first
needed. It confirms each version and milestone that they save in their own name.
Those saved in another name are not confirmed. A library that is not encrypted
confirms nothing, as anyone who copied it would have the key. If the key or an earlier
record is damaged, a version is still saved, but not confirmed.

`checkConfirmations` says what is confirmed and by which key. What that proves is
described [with the file](history-file.md#what-the-checks-prove). `listPeople` has
the keys that came with documents added before, the name each first used, and
whether it is one of your own. Compare before calling `addHistory`: a name that you
know with a key that you do not is worth pointing out.

### What was sent

`sent.addSent(record)` records who a document went to, which versions were in it,
and the SHA-256 of the file. `findSent` finds the record by that, or by a random id
that the app put in the file, when it comes back. `collectHistory` and
`writeHistoryFile` never include these records.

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
  including `leftOutBefore`, `confirmation` and unknown `lineage` fields, as they are
  part of what is checked;
- refuse versions and milestones whose confirmation does not fit, and keep each
  person's private key where only they can use it, or confirm nothing;
- show records of sending only to those who may see the document;
- decide how long to keep things, and keep backups.

[`test/library-rules.ts`](../test/library-rules.ts) holds the tests that every
library has to pass, whatever it is built on.

## On this computer

The folder is `STET_LIBRARY` if that is set, or `.stet` in the user's home. Only
that user can open it. It is not encrypted until an app [encrypts
it](#encryption).

```
library.json                    {"format": "stet-library", "formatVersion": 1}
encryption.json                 only if it is encrypted
backup-settings.json            {"folder": …, "name": …} if it is backed up
backup-done.json                {"name": …, "completedAt": …}
deleted/<copy>.json             {"deletedAt": …}, see [Backups](#backups)
person.json                     {"id": …, "name": …}
confirmation-key.json           {"key": …, "privateKey": …, "createdAt": …}
people/<key>.json               {"key": …, "name": …, "firstSeenAt": …, "isYou": …}
documents/<key>/document.json   {"documentId": …, "title": …, "fileExtension": …}
documents/<key>/versions/1.json what is recorded about a version
documents/<key>/content/<hash>  the document as saved, named by its SHA-256
documents/<key>/milestones/1.json
documents/<key>/sent/<key>.json who it was sent to
documents/<key>/draft.json      if it is a separate draft of another
```

- `<key>` is the first 32 hex digits of the SHA-256 of the id of the document or
  record, or of the person's key. Ids can come from somebody else's file, so none is
  used as a path.
- `privateKey` is PKCS #8 in base64. It is only there once the library is encrypted.
- `formatVersion` becomes 3 with the first confirmation or record of sending. Older
  versions of Stet then refuse the library.
- The records have the same fields as in a [history file](history-file.md).
- Versions and milestones are numbered from 1 with none missing.
- A document is there once `versions/1.json` is. Content is written before the
  record that names it. Anything without a first version was never finished.
- A numbered record is added whole, and only if nobody else added it first. That
  is what decides which of two apps saved the next version. It is never changed.

To use another kind of storage in the same layout, implement `LibraryFiles`: five
operations, of which `create` must be atomic. What it is given is already
encrypted if the library is.

A folder shared through a syncing service is not safe to use as a library: two
computers can both add version 5 before either sees the other's. Use a hosted
library to share one.

## Encryption

```ts
const recoveryCode = await createRecoveryCode() // 7K2M-…, to be kept by the person
await library.encrypt({ recoveryCode })
```

This encrypts what is there and all that is added later. Apps that have the
library open carry on. If it is stopped halfway, the next app to open the library
finishes it.

A library has one random key, and several ways to get it:

- **This computer.** `findComputerKeys()` keeps it for the person signed in: in
  the login keychain on macOS, encrypted by Windows (DPAPI) in
  `%LOCALAPPDATA%\Stet\keys`, or in the desktop keyring on Linux, which needs
  `secret-tool`. It gives `null` where there is no such place, as on many servers.
- **The recovery code**, for when that is lost. `openLibrary` throws
  `library_locked` if it has no key. Ask for the code and pass it as
  `recoveryCode`. The computer then keeps the key again if it can.

`encrypt` asks for a recovery code because nobody can open a library that has lost
all its ways in. Before calling it, have the person type the code back or show in
some other way that they have kept it. `checkRecoveryCode` tests one later, and
`replaceRecoveryCode` makes another. The old code still opens older copies of the
library.

An app that keeps unsaved work of its own can encrypt it with
`keyFor('its purpose')`.

### What it does and does not protect

It protects a copy of the folder, such as one in a backup or on a stolen disk, and
shows if a file was altered or moved. It does not protect against a program that
runs as the same person, or hide how many documents and versions there are, how
large they are or when they were saved. Somebody who can change the folder could
put an older copy of a file back. A receipt kept elsewhere shows if history is missing.

Overwritten files may stay on a disk for a while. Full-disk encryption covers
those, and any documents saved outside the library.

### How files are encrypted

`library.json` then has `"formatVersion": 2` or more, which the first versions of
Stet refuse, and `isFullyEncrypted`. Only while that is `false` may a file still be unencrypted.
`encryption.json` has:

| Field       | What it is                                                           |
| ----------- | -------------------------------------------------------------------- |
| `libraryId` | What a computer keeps the key under                                  |
| `check`     | Nothing, encrypted at the place `encryption.json`. Shows a wrong key |
| `waysIn`    | `{kind, createdAt, key}` for each. Kinds that are not known are kept |

Every other file keeps its place, except that `content/<hash>` is named by the
HMAC-SHA-256 of the hash. Each holds, in order:

1. `STETENC1`, 8 bytes;
2. a random nonce, 12 bytes;
3. the content under AES-256-GCM, with its tag. The additional data is the path in
   the layout above, with the real content hash.

Keys come from the 32-byte library key by HKDF-SHA-256 with no salt. The `info` is
`stet library files`, `stet library content names`, `stet key check` or
`stet app: <purpose>`.

A recovery code is 26 random characters of `0123456789ABCDEFGHJKMNPQRSTVWXYZ`, which
is 130 bits, and two that check the rest. They come from the first two bytes of its
SHA-256, each modulo 32. Its 26 characters, by HKDF with `stet recovery code`, give
the key that encrypts the library key at the place `key of <libraryId>`.

## Backups

```ts
const library = await openLibrary(createFolderFiles(folder), {
  computerKeys: await findComputerKeys(),
  backupPlaces: createBackupPlaces(folder),
})
await library.backup.setUp({ folder: '/media/someone/USB stick' })
await library.backup.run() // after each save
await library.backup.run({ everything: true }) // when the app starts, then hourly
```

Only an encrypted library can be backed up, and files are copied as they are kept,
so nothing readable leaves the library. Unlike the library itself, a backup can be
in a synced folder: one library writes to it, and each new backup has a folder of
its own.

`run` does nothing until a backup is set up. It fails with `backup_unavailable` if
the drive is not connected, and never starts the backup again somewhere else. The
next run catches up. `status().completedAt` says when everything was last backed
up, for an app to warn with.

A deleted document stays in the backup for 30 days. `listDeleted`,
`restoreDeleted` and `deleteForGood` work with those. One that goes missing from the
library without being deleted is kept until someone deletes it for good. A syncing
service may keep files that were deleted for longer.

To restore, pass one of `findBackups(places, folder)` to `restoreBackup` with the
recovery code. It adds each document to a library through `addHistory`, which checks
it, and leaves alone those that are there already. It encrypts the library with the
same code first if it is not encrypted. The result says what was incomplete or
missing, as a synced folder may not have arrived in full. It can then be done again.

What was sent comes back with each document. The library also takes on the person and
their key, unless it has its own. It then keeps its own and lists the other as yours.

### How it is laid out

```
Stet backup <8 hex digits>/
  backup.json                   {"format": "stet-backup", "formatVersion": 1, …}
  library.json, encryption.json, person.json, confirmation-key.json, people/…
  documents/<copy>/…            as in the library
  documents/<copy>/backup.json  {"updatedAt": …, "versions": …, "milestones": …}
  deleted/<copy>.json
```

`<copy>` is the document's `<key>`, a dot, and the first 16 hex digits of the
SHA-256 of its encrypted `versions/1.json`. That keeps a deleted document apart from
a later one with the same id. Only the `backup.json` files, `library.json` and
`encryption.json` are not encrypted. The counts in them show what should be there.
