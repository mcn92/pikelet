# Releasing

Both packages are published together, at the same version, by
[`.github/workflows/release.yml`](.github/workflows/release.yml) when a
`v*` tag is pushed. Nothing is published from a laptop.

## Cutting a release

1. Set the same version in `packages/pikelet-wasm/package.json` and
   `packages/pikelet/package.json`, make pikelet depend on exactly that
   pikelet-wasm, run `npm install` to update `package-lock.json`, and move
   the CHANGELOG's Unreleased section under the version.
2. Commit, push to `main`, and wait for CI to pass.
3. Tag the commit and push the tag:
   ```bash
   git tag v0.19.0
   git push origin v0.19.0
   ```
4. The release workflow runs every CI job on the tagged commit, checks
   that the tag matches both versions and the pin, packs both packages,
   and waits for approval in the `npm` environment. Approve it in the
   Actions tab; it publishes pikelet-wasm, then pikelet, each with a
   provenance attestation. A version with a prerelease part
   (`0.19.0-rc.1`) is published under the `next` dist-tag, not `latest`.
5. Check from a clean directory: `npx -y pikelet@<version> --version`, and
   `npm view pikelet-wasm@<version> dist.attestations` shows the
   provenance.

If a job fails, fix it on `main`, delete the tag (`git push origin
:refs/tags/v0.19.0`, `git tag -d v0.19.0`) and tag the fixed commit. A
version npm has accepted cannot be published again; bump the patch.

## One-time setup

- **npm trusted publishers.** On npmjs.com, for each of `pikelet-wasm` and
  `pikelet`: Settings → Trusted publishing → GitHub Actions, with
  organization or user `mcn92`, repository `pikelet`, workflow file
  `release.yml` and environment `npm`. Once both publish from CI, the
  packages' publishing access can be set to require two-factor
  authentication and disallow tokens.
- **The `npm` environment.** In the repository, Settings → Environments →
  New environment `npm`, with the maintainer as a required reviewer and
  deployment limited to tags matching `v*`.
- **Secrets.** None for npm. The CI jobs the release runs use
  `SONAR_TOKEN`, which the workflow passes through.
