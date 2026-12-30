# Release a version

```sh
npm login        # once per machine
gh auth login    # once per machine
bun run release
```

Run it from an up-to-date `main` with nothing uncommitted. Docker must be running, because the [release checks](ci.md) come first.

The command then:

1. asks for the new version. Pick `as-is` to release the version already in `package.json`, as for the first release.
2. updates `package.json` and the site, commits `chore: release vX.Y.Z`, tags it and pushes both.
3. creates the GitHub release, with notes from the commits since the last tag.
4. builds the package and publishes it to npm. npm may ask for a two-factor code.

To skip the version prompt, pass the version: `bun run release --release patch --yes`.

## Commit messages

The release notes list commits that start with `feat:`, `fix:` or `perf:`, with an optional scope such as `fix(site):`. Add `!` for a breaking change (`feat!:`). Other commits are left out, so use `docs:`, `test:`, `ci:` or `chore:` for those.

## If it stops partway

Before the version is tagged, fix the problem and run `bun run release` again. After that, don't pick a new version. Run only the steps that are left:

```sh
bunx changelogithub            # GitHub release, safe to repeat
bun publish --access public    # npm
```

npm never accepts the same version twice, so fix a bad release with a new one.
