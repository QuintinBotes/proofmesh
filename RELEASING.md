# Releasing

Proofmesh is published to npm as three packages: `proofmesh` (the CLI, with the C# adapter staged inside), `@proofmesh/adapter-typescript` and `@proofmesh/adapter-syntax`. No container image is published. A maintainer publishes by hand from their own npm login; CI never publishes and holds no npm token. `docs/proofmesh/release.md` describes the release tooling.

## Once

- Create the npm organisation `proofmesh` (the `@proofmesh` scope does not exist yet) and add the maintainers who may publish.
- Turn on two-factor authentication for publishing on each maintainer's npm account.

## Each release

1. On a clean `main` at the commit to release, rename `## Unreleased` in `CHANGELOG.md` to the version, set the same `version` in the three `package.json` files, and merge that as a pull request with CI green.
2. Tag it: `git tag -a vX.Y.Z -m "Proofmesh X.Y.Z" && git push origin vX.Y.Z`, and make the GitHub release from the notes (mark a preview as a pre-release).
3. Build and pack from the tag, with the .NET 10 SDK on the path so the C# adapter is included:

   ```sh
   git checkout vX.Y.Z
   pnpm install --frozen-lockfile && pnpm build
   dotnet build adapters/csharp -c Release
   pnpm release:pack                 # release/out/*.tgz and manifest.json
   ```

   `pack` warns when the C# adapter is not built; do not publish such a pack.
4. Check each tarball, then smoke-install all three into a throwaway prefix and home:

   ```sh
   cd release/out
   for t in *.tgz; do npm publish --dry-run "$t"; done
   export HOME=$(mktemp -d) npm_config_cache=$(mktemp -d); P=$(mktemp -d)
   npm i -g --prefix "$P" ./proofmesh-adapter-syntax-*.tgz ./proofmesh-adapter-typescript-*.tgz ./proofmesh-*.*.*.tgz
   "$P/bin/proofmesh" --version && "$P/bin/proofmesh" init
   ```

   Then `repo add` and `index` a small repository with a TypeScript, a C# and a Python file; `proofmesh status` should list each at its `precise:` tier.
5. Publish the adapters first, because `proofmesh` depends on their exact versions:

   ```sh
   npm publish ./proofmesh-adapter-syntax-X.Y.Z.tgz
   npm publish ./proofmesh-adapter-typescript-X.Y.Z.tgz
   npm publish ./proofmesh-X.Y.Z.tgz
   ```

   A preview can go out with `--tag next` so that `npm i proofmesh` keeps the last stable version.
6. On a clean machine: `npm i -g proofmesh && proofmesh init && proofmesh --version`.
7. Move the `proofmesh` entry of the `QuintinBotes/claude-plugins` catalog to the new tag.
