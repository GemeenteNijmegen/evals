# Releasing

Pushing a `v*` tag runs `.github/workflows/release.yml`. It type-checks and tests, stops if the tag and the version in `package.json` differ, builds the bundles and publishes `@gemeentenijmegen/evals` to npm with provenance. It uses [npm trusted publishing](https://docs.npmjs.com/trusted-publishers/), so there is no npm token to store.

## A release

1. In a pull request, set the new version: `npm version <patch|minor|major> --no-git-tag-version`. Merge it.
2. On the updated `main`, check the tag and push it:

   ```sh
   node scripts/check-release-tag.mjs v1.2.3
   git tag v1.2.3
   git push origin v1.2.3
   ```

3. Check that the Release workflow succeeded and that npm shows the version with its provenance.

A published version can't be replaced. If something is wrong with it, release a new version. If the workflow failed before publishing, fix the cause, delete the tag (`git push --delete origin v1.2.3`, `git tag -d v1.2.3`) and tag again.

Pre-release versions such as `1.2.3-rc.1` are not supported: `npm publish` refuses them without a `--tag`.

## Once: the first version and trusted publishing

npm only lets you set up a trusted publisher for a package that [already exists](https://docs.npmjs.com/cli/v11/commands/npm-trust/), so publish the first version by hand. The GitHub repository must be public, or npm generates no provenance.

1. From a clean checkout of `main`, with `zip` installed and an npm account that may publish in the `@gemeentenijmegen` scope:

   ```sh
   npm ci
   npm run typecheck && npm test
   npm login
   npm publish --access public
   ```

   This version has no provenance. Don't push a tag for it: the workflow would try to publish it again and fail.

2. Shortly before the next release, open the package on npmjs.com, go to Settings, Trusted publishing, and add a GitHub Actions publisher:
   - Organization or user: `GemeenteNijmegen`
   - Repository: `evals`
   - Workflow filename: `release.yml`
   - Environment name: empty
   - Allowed actions: tick `npm publish` (by default only `npm stage publish` is allowed)

   npm doesn't check these values when you save them. The configuration **expires if nothing is published with it within 2 days**; if that happens, delete it and add it again.

3. After the first release through the workflow, set Settings, Publishing access to "Require two-factor authentication and disallow tokens".

Anyone who can push a `v*` tag can publish. Restrict that with a tag ruleset in the GitHub repository settings.
