# Contributing to Stet

Thanks for your interest in Stet, Obiter Research's open-source version history
for documents, licensed under the [MIT License](LICENSE).

## Ground rules

- Keep changes focused and reviewable.
- Add or update tests for behaviour changes.
- Use synthetic fixtures only. Never commit real legal documents, private
  matter material, customer data, or third-party confidential documents.
- Never commit machine-local paths, credentials, secrets, or references to
  private tooling or repositories.
- By contributing, you agree that your contribution is licensed under the MIT
  License and you certify the Developer Certificate of Origin (DCO) described
  below.

## Local setup

Stet uses [Bun](https://bun.sh). The pinned version is in
[`.bun-version`](.bun-version) (currently Bun 1.4.2) and is declared in
`packageManager` in `package.json`.

```sh
git clone <your fork>
cd stet
bun install
bun run check
bun run test
```

## Commands

| Command          | What it does                                        |
| ---------------- | --------------------------------------------------- |
| `bun run build`  | Build the package into `dist/`                      |
| `bun run test`   | Run the tests                                       |
| `bun run check`  | Check types, lint, import boundaries and formatting |
| `bun run format` | Format the repository with Prettier                 |

## Testing

- Tests use `bun test`.
- Prefer focused tests that exercise behaviour and edge cases rather than
  implementation details.
- Keep tests deterministic and independent: no network access, no reliance on
  wall-clock time, and no shared mutable state between tests.
- Build test documents programmatically with synthetic content. Do not add real
  documents or private material to fixtures.
- When fixing a bug, add a regression test that fails without the fix.

## Pull request checklist

- [ ] `bun run check` passes (`typecheck`, `lint`, `format:check`).
- [ ] `bun run test` passes.
- [ ] `bun run build` passes.
- [ ] New or changed behaviour is covered by tests using synthetic fixtures.
- [ ] No real or private documents, credentials, secrets, local paths, or
      private provenance references are included.
- [ ] Public API, README or docs are updated when behaviour or usage changes.
- [ ] Every commit carries a DCO `Signed-off-by:` sign-off (`git commit -s`).
- [ ] The pull request description explains the problem, the approach, and
      how the change was verified. Call out intentional breaking changes.

## Developer Certificate of Origin (DCO 1.1)

Stet uses the [Developer Certificate of Origin
1.1](https://developercertificate.org/) instead of a Contributor License
Agreement (CLA).

Sign off every commit you author:

```text
Signed-off-by: Your Name <you@example.com>
```

Use `git commit -s` (or `git commit --signoff`) to add the trailer
automatically. The name and email must match your Git commit identity
(`git config user.name` and `git config user.email`), and you must have the
right to submit the contribution under the project's MIT License.

### Why DCO rather than a CLA

- **Inbound = outbound under MIT.** A sign-off certifies that the contributor
  has the right to submit the work under the repository's MIT License. No
  separate copyright assignment, license grant form or CLA signature is
  required.
- **Low barrier for a standalone MIT library.** Stet is a standalone,
  MIT-licensed library. The DCO keeps contribution
  lightweight and familiar while contributors retain copyright in their work.
- **No relicensing leverage.** Because there is no CLA or copyright assignment,
  Stet's outbound license remains MIT. Relicensing the project away from MIT
  in future would require consent from the relevant copyright holders (or a
  deliberate future policy change with contributor agreement). This matches the
  project's MIT open-release commitment.

### DCO 1.1 certification

By making a contribution to this project and signing off, you certify the
Developer Certificate of Origin, version 1.1:

- (a) The contribution was created in whole or in part by you and you have the
  right to submit it under the open source license indicated in the file; or
- (b) The contribution is based upon previous work that, to the best of your
  knowledge, is covered under an appropriate open source license and you have
  the right under that license to submit that work with modifications, whether
  created in whole or in part by you, under the same open source license
  (unless you are permitted to submit under a different license), as indicated
  in the file; or
- (c) The contribution was provided directly to you by some other person who
  certified (a), (b) or (c) and you have not modified it; and
- (d) You understand and agree that this project and the contribution are
  public and that a record of the contribution (including all personal
  information you submit with it, including your sign-off) is maintained
  indefinitely and may be redistributed consistent with this project or the
  open source license(s) involved.

The canonical DCO 1.1 text is available at
<https://developercertificate.org/>.
