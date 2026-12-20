# Security Policy

Scribo parses and writes untrusted `.docx` (OOXML) packages, so package and XML
handling are security-sensitive. Security reports are welcome and handled
privately.

## Supported versions

Scribo is pre-1.0 and under active extraction. Security fixes land on the
default branch and in the next release; there are no backports to older pre-1.0
versions. Include the affected commit SHA, published package version (for
example `@scribo/ooxml`), or both in your report.

## Reporting a vulnerability

Do not open a public GitHub issue, discussion or pull request for a suspected
vulnerability.

- **Preferred:** open a private report through GitHub Security Advisories for
  this repository (Security → Advisories → Report a vulnerability). This keeps
  the report, discussion and fix private until coordinated disclosure.
- **Alternative:** email `security@obiter.dev` with a clear subject such as
  "Scribo security report". If you cannot use either channel, open a minimal
  public issue asking for a private contact channel without disclosing details.

Please include:

- the affected commit or version and package (`@scribo/ooxml`);
- a minimal reproducer using synthetic input bytes or a synthetic `.docx`,
  plus observed and expected behaviour;
- an impact assessment (for example crash, excessive memory or CPU use, path
  traversal, XML/entity handling, or round-trip data loss or corruption);
- any suggested fix or mitigation.

Do not attach real or private legal or customer documents, credentials, or
secrets. Replace them with synthetic fixtures that still reproduce the issue.

## Scope

In scope:

- OOXML/`.docx` package parsing and serialisation in `@scribo/ooxml`
- ZIP handling and package limits: decompression bombs, entry-count, size or
  compression-ratio limits, memory or CPU exhaustion, and untrusted archive
  metadata
- XML parsing safety: DTDs, external entities, entity expansion, malformed or
  hostile part XML, and relationship or content-type handling
- round-trip integrity and data-loss issues triggered by untrusted documents
- path traversal or unexpected file writes if a consuming workflow extracts or
  writes package parts
- vulnerabilities in dependencies that materially affect the above

Out of scope:

- vulnerabilities in applications that consume Scribo (report those to the
  consuming project)
- reports that require real confidential documents
- social engineering, or missing hardening without a concrete security impact
- upstream dependency issues with no Scribo-specific exploit path (still
  welcome as a heads-up; report upstream as well)

## Response

We aim to acknowledge reports within 3 business days, confirm impact and a
remediation plan as soon as possible, and coordinate disclosure with the
reporter. Please allow a reasonable window to ship a fix before public
disclosure. We will credit reporters who wish to be acknowledged.
