# Security Policy

Stet reads documents that may come from anyone, and people rely on what it says
about their history. Security reports are welcome and handled privately.

## Supported versions

Stet is pre-1.0. Fixes land on the default branch and in the next release, with
no backports.

## Reporting a vulnerability

Do not open a public GitHub issue, discussion or pull request for a suspected
vulnerability.

- **Preferred:** open a private report through GitHub Security Advisories for
  this repository (Security → Advisories → Report a vulnerability).
- **Alternative:** email `security@obiter.dev` with a subject such as "Stet
  security report".

Please include the affected commit or version, a minimal reproducer using
synthetic documents, and what you think the impact is. Never attach real or
private documents, credentials or secrets.

## Scope

In scope:

- a changed, removed or reordered version that Stet reports as intact
- a history receipt that verifies against a history it was not made from
- a version or milestone attributed to someone who did not make it, through a
  fault in Stet rather than in what the host told it
- crashes, or excessive memory or CPU use, caused by an untrusted document

Reading and writing the Word file format itself is done by `@scribo/ooxml`.
Report faults in that to [Scribo](https://github.com/ObiterDictum/scribo).

## Response

We aim to acknowledge reports within 3 business days, and to agree disclosure
with the reporter.
