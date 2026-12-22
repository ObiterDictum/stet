# The history file, version 2

A history file holds one document, its versions, and a record of who saved each
one and when. It may leave versions out, and then says how many. This page is all a program needs to read or write
one. Nothing here depends on Stet.

- Extension: `.stet`
- Media type: `application/vnd.stet.history+zip` (not registered with IANA)

"Must" marks what a file has to satisfy. A reader refuses a file that does not,
rather than using the parts that look right.

## Layout

A history file is a ZIP archive:

```
README.txt        for people; programs ignore it
history.json      the record
versions/1.docx   the first version, exactly as it was saved
versions/2.docx
...
```

Renamed to `.zip`, it opens in any archive program, and each version opens in
whatever normally opens such a file.

- A version's file is `versions/n.ext`. `n` is its place in the whole history,
  counting from 1 and including versions left out, without leading zeros. `ext`
  is `document.fileExtension`.
- Every version listed must have its own file, even if two are identical.
- No name under `versions/`, nor `history.json`, may appear twice.
- Entries must be stored or deflated, and not encrypted. ZIP64 is not used.
- Readers ignore any other entry. Nothing may depend on one.

## `history.json`

UTF-8 JSON with exactly these fields. All are required, except where marked.

```json
{
  "format": "stet-history",
  "formatVersion": 2,
  "document": {
    "id": "lease",
    "title": "Lease of Unit 4",
    "fileExtension": "docx"
  },
  "versions": [
    {
      "versionId": "ver_1",
      "parentVersionId": null,
      "contentHash": "<64 hex digits>",
      "authorId": "a-smith",
      "authorName": "A. Smith",
      "createdAt": "2026-03-02T09:00:00.000Z",
      "reason": "First draft"
    }
  ],
  "milestones": [],
  "draftOf": null,
  "historyDigest": "<64 hex digits>",
  "extensions": {}
}
```

`extensions` is optional. It holds anything that this page does not describe, each
under a name of its own, such as `example.com/vouched-names`. A file has to make
sense without them: ignore those you do not know, and never treat one as checked.
Stet has none yet, and leaves them out of files that it writes.

Ids are strings of 1 to 255 characters. Hashes are SHA-256, in lowercase hex.
Dates are ISO 8601 with a time and an offset or `Z`.

### `document`

| Field           | Meaning                                               |
| --------------- | ----------------------------------------------------- |
| `id`            | Identifies the document. The same in every copy.      |
| `title`         | For people. At most 1,000 characters; may be empty.   |
| `fileExtension` | 1 to 16 lowercase letters or digits, without the dot. |

### `versions`

Between 1 and 10,000 versions, oldest first.

| Field                   | Meaning                                                                                                                            |
| ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `versionId`             | Unique in the file.                                                                                                                |
| `parentVersionId`       | The `versionId` of the version before it; `null` for the first.                                                                    |
| `contentHash`           | SHA-256 of the version's file.                                                                                                     |
| `authorId`              | Who saved it, for programs.                                                                                                        |
| `authorName`            | Who saved it, for people. 1 to 1,000 characters.                                                                                   |
| `createdAt`             | When it was saved.                                                                                                                 |
| `reason`                | What the author said about it, at most 10,000 characters, or `null`.                                                               |
| `restoredFromVersionId` | Optional. The earlier version this one brought back.                                                                               |
| `lineage`               | Optional. An object with `baseVersionId` (the parent), `versionId` (this one) and anything else kept by the program that saved it. |
| `leftOutBefore`         | Optional. See below.                                                                                                               |
| `confirmation`          | Optional. See [Confirmations](#confirmations).                                                                                     |

New version ids should be random. Two people may carry on from the same file,
and a count would give different versions the same id.

### Versions left out

A version has `leftOutBefore` if the file leaves out the versions just before it:

| Field            | Meaning                                                                     |
| ---------------- | --------------------------------------------------------------------------- |
| `count`          | How many, from 1 to 1,000,000.                                              |
| `afterVersionId` | The `versionId` listed before this one; `null` if this is the first listed. |
| `digestBefore`   | The digest at that version (see `historyDigest`), or `null` with it.        |
| `digestAfter`    | The digest at the last version left out.                                    |

`parentVersionId` still names the true parent, which is then not in the file, and
`restoredFromVersionId` may name a version that is not in it either. Nothing else
about the missing versions is recorded.

A file does not say that versions after its last one exist. It is the history up
to that version.

A program must not present text that first appears after a gap as the work of
whoever saved that version. It may come from one that was left out.

### `milestones`

Names given to the versions listed, in the order they were added.

| Field                                 | Meaning                                               |
| ------------------------------------- | ----------------------------------------------------- |
| `id`                                  | Should be unique. Some older histories repeat them.   |
| `documentId`                          | `document.id`                                         |
| `versionId`                           | The version it names.                                 |
| `label`                               | 1 to 120 characters.                                  |
| `note`                                | At most 2,000 characters, or `null`.                  |
| `final`                               | `true` if nothing should follow that version.         |
| `authorId`, `authorName`, `createdAt` | As for a version.                                     |
| `receipt`                             | The history as it stood when the milestone was added. |
| `confirmation`                        | Optional. See [Confirmations](#confirmations).        |

A receipt has `version` (`1`), `documentId`, `versionId` (the milestone's),
`versionCount` (the version's place in the whole history, from 1), `contentHash` (the
version's), `historyDigest` (at that version, see below) and `issuedAt`.
All must agree with `versions`.

### Confirmations

Whoever saved a version, or added a milestone, may have confirmed it with a private
key. Then it has a `confirmation`:

| Field       | Meaning                                                          |
| ----------- | ---------------------------------------------------------------- |
| `key`       | `ed25519:` and the 32-byte public key in base64, with padding.   |
| `signature` | The 64-byte signature in base64, with padding. RFC 8032, Ed25519 |

For a version, what is signed is the UTF-8 of `stet-version-v1`, a newline, and the
canonical JSON of an object with `documentId`, `versionId`, `position` (its place in
the whole history, from 1) and `historyDigest` (at that version). So it covers
everything recorded up to then. With versions left out it still holds, and only if
their number is right.

For a milestone it is `stet-milestone-v1`, a newline, and the canonical JSON of the
milestone without `confirmation`.

Another method may follow, with another name before the colon. Show what was
confirmed by a method you do not know as not checked, rather than refuse the file.

### `draftOf`

`null`, unless the document is a separate draft of another. Then it has
`draftId` (this `document.id`), `documentId` and `versionId` (what it was started
from), `authorId`, `authorName`, `createdAt`, and `combined`: `null`, or the
`draftVersionId`, `versionId` and `createdAt` of the last time it was combined
back. The other document has a history file of its own.

### `historyDigest`

Covers everything recorded in `versions`. With `entry` as each version in turn,
in canonical JSON and without `leftOutBefore` and `confirmation`, and `+` joining UTF-8 strings:

```
digest 1 = sha256("document-history-v1" + "\n" + entry 1)
digest n = sha256(digest n-1 + "\n" + entry n)
```

For a version with `leftOutBefore`, its `digestAfter` is used as digest n-1.

`historyDigest` is the last of them. A digest is written in lowercase hex, also
when it goes into the next. Canonical JSON has the keys of every object sorted
by UTF-16 code unit, no whitespace, and strings and numbers written as
JavaScript's `JSON.stringify` writes them.

## Reading one

1. Refuse a `formatVersion` you do not know. Any change to the fields raises it.
2. Limit how much you unpack. A small archive can claim to hold a great deal.
3. Check that each version's parent is the one before it or, where versions were
   left out, that `afterVersionId` and `digestBefore` match the one before it.
4. Check every version's file against its `contentHash`.
5. Check `historyDigest`, and each milestone's receipt.
6. Check every confirmation, and refuse the file if one does not fit. Do not show a
   version as confirmed only because it has the field.

Version 1 is the same without `confirmation` and `extensions`, and may have neither.

## With a password

A file may be protected by a password. It is then a ZIP archive with other entries:

```
README.txt        for people; says that it needs a password
protection.json   how the password is used
history.sealed    a whole history file, encrypted
```

```json
{
  "format": "stet-protected-history",
  "formatVersion": 1,
  "password": {
    "method": "pbkdf2-sha256",
    "rounds": 600000,
    "salt": "<16 random bytes in base64>"
  }
}
```

PBKDF2 with HMAC-SHA-256 turns the password into 32 bytes. `history.sealed` is
encrypted with those as in a [library](library.md#how-files-are-encrypted), with the
`info` `stet file password` at the place `protected history file`. Refuse fewer
than 600,000 rounds, or more than 10,000,000.

The password is UTF-8 in Unicode form NFC. One that Stet made is 14 random
characters and two that check them, as in a recovery code. If what was typed fits
that, in any case and with or without spaces and dashes, only the 14 are used.

Nothing of the document shows without the password, apart from its rough size.
Nobody can recover a password, and one that is easy to guess can be guessed, as
there is no limit to how often somebody with the file may try. Send it some other
way than the file.

Treat the versions themselves as files from whoever sent them.

## What the checks prove

They show that a file is whole and agrees with itself. That catches damage, and
changes made by someone who did not also redo the record. They do not show who
wrote it: anyone can make a complete, consistent file with any names and dates in
it. A receipt kept somewhere else does show whether the history up to that point
was later rewritten.

A confirmation shows more: that the holder of one private key saved that version,
with that name, time and content, on top of that history. Two with the same key
come from the same holder. It does not show who that is, as the name is what they
typed, or that the time is right. Someone can also take confirmations out, or start
again under a key of their own. So compare keys with those seen before, and say so
if a name comes with another key. Vouching for names is up to whoever knows them.

Versions left out are taken on trust by whoever receives the file: the digest is
the sender's word, and so is the count unless the version after them is confirmed. Someone who has the whole history can check
them, because the digest at every version after the gap has to match.

## What sending one gives away

Every version in it, including text deleted since, with the name and note recorded
for each, and whatever is inside the documents, such as comments and tracked
changes. Leave out the versions a recipient should not have, or send the document
alone. Separate drafts are never included.

A confirmation is lasting evidence that you saved that wording. Your key is the same
in every document, so two people who each have one can tell that both are yours.

Who a document was sent to is never in the file. A library keeps that to itself.

Of versions left out, a file gives away how many there were, and the ids of some.
`lineage` on a version that is included may describe how it differs from its
parent, if the program that saved it put that there. The digest cannot be turned
back into what it covers, but it can confirm a guess that is right in every
detail: the exact file, ids, name, note and time.
