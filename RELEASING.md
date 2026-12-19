# Releasing

Each SDK is released on its own by pushing a tag. `.github/workflows/release.yml`
checks that the tag matches the package's version, runs the tests and
publishes. No registry token is kept in this repository: every registry trusts
this repository's release workflow (trusted publishing).

| Tag | Publishes | Install |
| --- | --- | --- |
| `ruby-v0.0.1` | the `overpay` gem | `gem install overpay` |
| `rust-v0.0.1` | `overpay-nip98`, then `overpay-sdk` | `cargo add overpay-sdk` |
| `typescript-v0.0.1` | `@overpay/sdk` | `npm install @overpay/sdk` |
| `python-v0.0.1` | `overpay` | `pip install overpay` |

## Once, before the first release

1. **GitHub:** Settings > Environments > New environment `release`. Add
   yourself as a required reviewer, so every release waits for your approval.
2. **RubyGems:** sign in at rubygems.org, then Profile > Trusted publishers >
   create a *pending* trusted publisher: gem `overpay`, repository
   `fathom-x/overpay-sdk`, workflow `release.yml`, environment `release`.
3. **PyPI:** sign in at pypi.org, then Your account > Publishing > add a
   *pending* publisher: project `overpay`, owner `fathom-x`, repository
   `overpay-sdk`, workflow `release.yml`, environment `release`.
4. **npm:** create the organization `overpay` (npmjs.com > Add organization;
   it owns the `@overpay` scope). npm allows trusted publishing only for a
   package that exists, so publish the first version once by hand:
   `cd typescript && npm ci && npm publish --access public`. Then on the
   package's Settings page add a trusted publisher: GitHub Actions,
   `fathom-x/overpay-sdk`, workflow `release.yml`, environment `release`.
5. **crates.io:** the same: the first version of each crate is published by
   hand with a token from crates.io > Account settings > API tokens:
   `cd rust && cargo login && cargo publish -p overpay-nip98 && cargo publish -p overpay-sdk`.
   Then on each crate's Settings > Trusted Publishing add
   `fathom-x/overpay-sdk`, workflow `release.yml`, environment `release`,
   and revoke the token.

After that, a release is: bump the version, merge, push the tag
(`git tag ruby-v0.1.1 && git push origin ruby-v0.1.1`), approve the run.

## Versions

- Ruby: `ruby/lib/overpay/version.rb`, and a line in `ruby/CHANGELOG.md`.
- Rust: `version` (and `overpay-nip98`'s version under
  `[workspace.dependencies]`) in `rust/Cargo.toml`; `cargo update -w`.
- TypeScript: `typescript/package.json` and `VERSION` in `typescript/src/client.ts`.
- Python: `python/pyproject.toml` and `python/src/overpay/_version.py`.

## Where the code comes from

The SDKs are developed in the Overpay monorepo, next to the API they
describe, and copied here with its `bin/export-sdks`. Change them there.
