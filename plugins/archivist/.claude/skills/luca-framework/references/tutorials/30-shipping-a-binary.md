# Ship and verify a standalone binary

Use `luca bundle` when a project should run as its own executable. For embedding the package into an existing application, see [embedding Luca](21-embedding-luca.md).

## Choose the runtime and command surface

```sh
luca bundle --help
luca bundle workshop --targets darwin-arm64,linux-x64 --builtins eval,describe
```

The default target is darwin-arm64; choose explicit targets for the machines you support. `--runtime` controls the Luca package used to build: `auto` uses the local checkout when available and otherwise the latest published package. Pin a package version for reproducible release builds.

Built-in commands are opt-in through `--builtins`; `run` is always present, and bundled assistants imply `chat` and `assistant`. Include `eval` and `describe` if consumers need runtime exploration. Review that choice as part of the product's command surface.

`--dryRun` generates the bundle project without installing or compiling it. Inspect that output before a release when changing discovery, imports, or bundled assets.

## Verify the compiled artifact outside the source project

After compilation, confirm the expected `dist/<name>-<platform>` artifact exists. Run the target that matches your machine, using an absolute binary path from a fresh directory outside the checkout:

```sh
/path/to/project/dist/workshop-darwin-arm64 --help
/path/to/project/dist/workshop-darwin-arm64 your-command --help
/path/to/project/dist/workshop-darwin-arm64 your-command
/path/to/project/dist/workshop-darwin-arm64 describe yourFeature
```

Replace command/helper placeholders with your project's actual names. The last command requires `--builtins describe`. Exercise at least one real behavior and failure path; help output only verifies dispatch and metadata. Test other targets on their native platform or appropriate CI runner.

Check that commands, features, routes, selectors, and required assets work without your source folders or local node_modules. For services, start the binary, verify a request, then stop it and confirm listener cleanup. Supply test configuration explicitly: a fresh cwd still shares machine-level Luca configuration and external services.

## Sign and notarize for macOS

An unsigned binary that someone downloads is blocked by Gatekeeper. To distribute to other Macs, sign with your own Apple Developer ID and have Apple notarize the result:

```sh
luca bundle workshop --sign
luca bundle workshop --notarize --notaryProfile my-notary
```

You need a paid Apple Developer account, a "Developer ID Application" certificate in your keychain, and a Mac to run the command on. Store the notary login once with `xcrun notarytool store-credentials my-notary --apple-id <you> --team-id <TEAMID>`. In CI, set `APPLE_ID`, `APPLE_APP_PASSWORD` and `APPLE_TEAM_ID` instead of a profile.

- `--notarize` implies `--sign`. Only `darwin-*` targets are signed; other targets are left as built.
- With more than one Developer ID certificate in the keychain, pick one with `--identity` (SHA, full name, or a unique part of the name).
- The certificate and the notary login must belong to the same Apple team, or Apple rejects the upload. Luca checks both before it starts the build.
- Luca signs with the JIT entitlements a compiled binary needs. Without them the binary still runs, but about 15x slower. Pass `--entitlements` only if you need more than the default.
- A bare executable cannot carry a stapled notarization ticket. Gatekeeper fetches it online on first run. Wrap the binary in a `.pkg` or `.dmg` if it must pass on a machine with no network.

Signing never happens on its own. `"luca": { "bundle": { "sign": { "identity", "notaryProfile" } } }` in package.json can record how to sign, but only the `--sign` or `--notarize` flag turns it on. Your name goes on every binary you sign, and Apple can revoke the certificate for all of them.

Bundled assistants are materialized under `~/.luca/bundles/<name>/assistants`. Editing source assistant files does not update an already compiled binary; rebuild and verify the new artifact.
