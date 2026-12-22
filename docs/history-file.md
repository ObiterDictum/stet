# The history file, version 1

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
  "formatVersion": 1,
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
  "historyDigest": "<64 hex digits>"
}
```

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

A receipt has `version` (`1`), `documentId`, `versionId` (the milestone's),
`versionCount` (the version's place in the whole history, from 1), `contentHash` (the
version's), `historyDigest` (at that version, see below) and `issuedAt`.
All must agree with `versions`.

### `draftOf`

`null`, unless the document is a separate draft of another. Then it has
`draftId` (this `document.id`), `documentId` and `versionId` (what it was started
from), `authorId`, `authorName`, `createdAt`, and `combined`: `null`, or the
`draftVersionId`, `versionId` and `createdAt` of the last time it was combined
back. The other document has a history file of its own.

### `historyDigest`

Covers everything recorded in `versions`. With `entry` as each version in turn,
in canonical JSON and without `leftOutBefore`, and `+` joining UTF-8 strings:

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

Treat the versions themselves as files from whoever sent them.

## What the checks prove

They show that a file is whole and agrees with itself. That catches damage, and
changes made by someone who did not also redo the record. They do not show who
wrote it: anyone can make a complete, consistent file with any names and dates in
it. A receipt kept somewhere else does show whether the history up to that point
was later rewritten.

Versions left out are taken on trust by whoever receives the file: the count and
the digest are the sender's word. Someone who has the whole history can check
them, because the digest at every version after the gap has to match.

## What sending one gives away

Every version in it, including text deleted since, with the name and note recorded
for each, and whatever is inside the documents, such as comments and tracked
changes. Leave out the versions a recipient should not have, or send the document
alone. Separate drafts are never included.

Of versions left out, a file gives away how many there were, and the ids of some.
`lineage` on a version that is included may describe how it differs from its
parent, if the program that saved it put that there. The digest cannot be turned
back into what it covers, but it can confirm a guess that is right in every
detail: the exact file, ids, name, note and time.
