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
3. creates the GitHub release, listing the commits since the last tag.
4. builds the package and publishes it to npm. npm may ask for a two-factor code.

To skip the version prompt, pass the version: `bun run release --release patch --yes`.

## Release notes

The notes list every commit since the last tag, using the first line of its message. To see them before a release:

```sh
bash scripts/release-notes.sh
```

To change them afterwards, edit the release on GitHub.

## If it stops partway

Before the version is tagged, fix the problem and run `bun run release` again. After that, don't pick a new version. Run only the steps that are left:

```sh
tag=v0.1.0    # the version that was tagged
bash scripts/release-notes.sh $tag | gh release create $tag --verify-tag --title $tag --notes-file -
bun publish --access public
```

npm never accepts the same version twice, so fix a bad release with a new one.
