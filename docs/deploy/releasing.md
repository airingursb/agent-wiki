# Releasing

A release is a version tag on `main`. Pushing `vX.Y.Z` runs `.github/workflows/release.yml`, which:

1. checks that the tag matches the version in the package manifests, then runs lint, build and tests;
2. packs the CLI (`scripts/pack-cli.mjs`), installs the tarball into a temp prefix and smoke-tests it (`scripts/npm-smoke.sh`), and publishes it to npm as `awiki` with [provenance](https://docs.npmjs.com/generating-provenance-statements);
3. builds the server image for `linux/amd64` and `linux/arm64` and pushes it to `ghcr.io/airingursb/agent-wiki` as `X.Y.Z`, `X.Y` and `latest`;
4. creates a GitHub release with generated notes once both are out.

A tag with a suffix (`v0.2.0-rc.1`) is a pre-release: npm gets it under the `next` dist-tag, the image gets only its exact tag, and the GitHub release is marked as a pre-release.

## Cutting a release

```sh
git switch -c release/0.2.0 origin/main
node scripts/set-version.mjs 0.2.0        # every package.json and VERSION in packages/core/src/index.ts
pnpm build && pnpm test && pnpm smoke:cli # the same checks the workflow runs
git commit -am "chore: release 0.2.0"
# open a PR, merge it, then tag the merge commit on main:
git switch main && git pull
git tag -a v0.2.0 -m "v0.2.0" && git push origin v0.2.0
```

`packages/cli/test/version.test.ts` fails if the versions drift apart.

## What the package contains

Only `awiki` is published. The `@awiki` scope on npm belongs to someone else, so `@awiki/core`, `@awiki/server` and `@awiki/reader` are never published: their builds go inside the `awiki` tarball under `lib/`, and the pack script rewrites the `@awiki/...` imports in the built JavaScript to relative paths. Their third-party dependencies (Hono, Kysely, `pg`, `better-sqlite3`, …) are dependencies of `awiki` and are installed as usual. Keep those version ranges identical across packages; the pack script refuses ranges that disagree.

## One-time setup

- **`NPM_TOKEN`**: a repository secret holding an npm granular access token that can publish `awiki`. Create it on npmjs.com and store it with `gh secret set NPM_TOKEN` (it reads the value from the prompt, so the token never appears in a shell history or a chat). Once the package exists, you can instead add this workflow as a [trusted publisher](https://docs.npmjs.com/trusted-publishers) on npmjs.com and delete the secret.
- **Image visibility**: GHCR creates the package as private on the first push. Make it public once, under the package's settings on GitHub (*Danger Zone → Change visibility*). The `org.opencontainers.image.source` label in the `Dockerfile` links the package to this repository.
