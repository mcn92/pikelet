# Releasing

Both packages are released together, at the same version.
[`.github/workflows/release.yml`](.github/workflows/release.yml) stages them
on npm when a `v*` tag is pushed, and each becomes public when you approve
it on npmjs.com.
Nothing is published from a laptop.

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
   Actions tab.
5. The workflow stages pikelet-wasm. On npmjs.com, open the package's
   Staged Packages tab, check the version and tag, and approve it with
   2FA. The workflow waits up to an hour for it to be downloadable (npm
   takes a few minutes after approval), then stages pikelet.
6. Approve pikelet the same way. Each package carries a provenance
   attestation. A version with a prerelease part (`0.19.0-rc.1`) is
   staged for the `next` dist-tag, not `latest`.
7. Once npm shows both, check from a clean directory:
   `npx -y pikelet@<version> --version`, and `npm view
   pikelet-wasm@<version> dist.attestations` shows the provenance. Asking
   for a version before it is live can leave a "not found" cached for five
   minutes.

If a CI job fails, fix it on `main`, delete the tag (`git push origin
:refs/tags/v0.19.0`, `git tag -d v0.19.0`) and tag the fixed commit. If the
workflow stops waiting for pikelet-wasm, approve it, then re-run the failed
job: a package that is already live is skipped. To abandon a release before
approval, reject what is staged on npmjs.com. A version that is public
cannot be published again; bump the patch.

## One-time setup

- **npm trusted publishers.** On npmjs.com, for each of `pikelet-wasm` and
  `pikelet`: Settings → Trusted publishing → GitHub Actions, with
  organization or user `mcn92`, repository `pikelet`, workflow file
  `release.yml` and environment `npm`. Under allowed actions leave
  `npm publish` unticked: staging is always allowed, and is all the
  workflow does. The packages' publishing access can also be set to
  require two-factor authentication and disallow tokens.
- **The `npm` environment.** In the repository, Settings → Environments →
  New environment `npm`, with the maintainer as a required reviewer and
  deployment limited to tags matching `v*`.
- **Secrets.** None for npm. The CI jobs the release runs use
  `SONAR_TOKEN`, which the workflow passes through.
