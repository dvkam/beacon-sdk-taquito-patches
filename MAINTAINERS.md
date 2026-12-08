# Maintainers

This repository maintains the ECAD Beacon SDK package line under the
`@ecadlabs/beacon-*` scope. ECAD maintainers decide releases and intake.

## Intake policy

- Historical lineage: `airgap-it/beacon-sdk`. External line we monitor:
  `trilitech/octez.connect`.
- Prefer narrowly scoped ports from published upstream releases or pinned
  commits, and record the source release, `gitHead` or commit in commit
  messages and pull requests.
- Do not treat external repos as automatic authority. Adopting a different
  package line is an explicit decision, separate from routine patch work.

## Releases

- Merge via pull request into `taquito-patches` after CI passes.
- Publish from signed tags. `release.yml` runs on any `v*` tag and does not
  verify the signature, so check it before pushing.
- The workflow filename configured in npm Trusted Publishers must match
  `.github/workflows/release.yml` exactly.

To release:

1. Set the version: `npm version <version> --no-git-tag-version && npm run version:sync`
2. Refresh the lockfile: `npm install --package-lock-only --ignore-scripts`
3. Tag and push: `git tag v<version> && git push origin taquito-patches --tags`
