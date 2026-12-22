# Cowork Runtime

Cowork Runtime packages the platform-specific tools and libraries used by the Cowork harness into one versioned release artifact.

The Cowork desktop app, CLI, and server are native Rust binaries (Bun is only used here to run this repository's build, verification, and test scripts). This runtime is the managed execution layer for scripts: Node, Python, package dependencies, and native utilities. Cowork reads, edits, renders, and converts Word, Excel, PowerPoint, and PDF files in its own code, so the runtime contains no LibreOffice or Poppler. Skills and plugins are separate application downloads from the Cowork skills marketplace and are never bundled into this archive.

## Maintainer guides

The [maintainer guide index](docs/README.md) covers:

- [updating an existing platform runtime](docs/updating-a-runtime.md);
- [adding macOS, Linux, or another platform](docs/adding-a-platform.md);
- [deciding which components to build, generate, or copy](docs/component-lifecycle.md);
- [the archive/install/environment contract](docs/runtime-contract.md);
- [publishing and rolling back releases](docs/releasing-and-rollback.md);
- [agent-coworker integration](docs/harness-integration.md);
- [runtime troubleshooting](docs/troubleshooting.md).

## Release contract

Each release uses an ISO-date version and a stable asset name:

| Host | Release asset | Notes |
| --- | --- | --- |
| Windows x64 | `cowork-runtime-win-x86.zip` | The `x86` asset label means the x86-64 compatibility payload. |
| Windows ARM64 | `cowork-runtime-win-x86.zip` | Runs through Windows x64 emulation for now. |
| macOS x64 | `cowork-runtime-macos-x86.zip` | Payload to be assembled later. |
| macOS ARM64 | `cowork-runtime-macos-arm64.zip` | Native Apple Silicon payload. |
| Linux x64 | `cowork-runtime-linux-x86.zip` | Payload to be assembled later. |
| Linux ARM64 | `cowork-runtime-linux-arm64.zip` | Payload to be assembled later. |

For version `2026-06-22`, the expected release tag is `runtime-2026-06-22`. Every ZIP has a sibling `.sha256` asset. Every payload also contains an Ed25519-signed schema-2 integrity manifest covering the exact file set, sizes, hashes, components, and entrypoints.

Installation is checksum-verified, extracted into a temporary directory, validated, then atomically promoted to:

```text
~/.cowork/runtime/2026-06-22/
```

`~/.cowork/runtime/current.json` selects the active version. There is no mutable `current/` directory or platform-dependent symlink.

## Component policy

The runtime is assembled from components rather than blindly cloning an upstream directory. [`runtime-components.json`](runtime-components.json) is the shared default, and a platform recipe may provide a narrower component plan.

Current bootstrap:

| Component | Current strategy | Intended direction |
| --- | --- | --- |
| Cowork manifest, checksums, installer | Generated/built here | Cowork-owned |
| Node ESM resolver | Built here | Cowork-owned |
| Relocatable launchers | Generated here | Cowork-owned |
| Node executable and package tree | Copied from the pinned reference payload | Assemble from official Node, a lockfile, and a supplied private artifact package |
| Python executable and packages | Copied from the pinned reference payload | Assemble from portable Python and a hashed requirements lock |
| Git, libheif, jxrlib | Copied from the pinned reference payload | Fetch or compile from pinned upstream releases per platform |
| `@oai/artifact-tool` | Direct copy | Remains a supplied release input unless build inputs become available |

Every installed `runtime.json` records the strategy, path, and provenance of each component. Replacing a copied component with a reproducible builder does not change archive names or the harness integration contract.

Extracted public dependency recipes live under [`recipes/win-x86`](recipes/win-x86/README.md) and [`recipes/macos-arm64`](recipes/macos-arm64/README.md). They deliberately keep `@oai/artifact-tool` and `artifact_tool_v2` outside the public build recipe as supplied inputs.

Large payloads are intentionally ignored by Git. `payloads/` is local staging and `dist/` contains release assets.

## Build the Windows payload

Install the small builder dependencies:

```powershell
bun install
```

Provide the release signing key through a private file. The public key under [`keys/`](keys/) is pinned by consumers; the private key must never enter the repository or build artifacts:

```powershell
$env:COWORK_RUNTIME_SIGNING_KEY_FILE = "$env:RUNNER_TEMP\cowork-runtime-release-1.pem"
```

In GitHub Actions, the private PEM is stored as the encrypted
`COWORK_RUNTIME_SIGNING_PRIVATE_KEY` repository secret and the key ID as the
`COWORK_RUNTIME_SIGNING_KEY_ID` repository variable. The **Runtime Release
Signing Preflight** workflow securely materializes the file, proves it matches
the pinned public key, exports `COWORK_RUNTIME_SIGNING_KEY_FILE` for subsequent
release steps, and removes it in an `always()` cleanup step.

Assemble from the current OpenAI reference runtime:

```powershell
bun run stage -- `
  --source "$env:USERPROFILE\.cache\codex-runtimes\codex-primary-runtime" `
  --asset win-x86 `
  --version 2026-06-22 `
  --force
```

This copies only the components marked `copied`, builds the Cowork-owned support layer, leaves out the document converters of the source payload, slims duplicated or unused payload weight, generates launchers, preserves the original source manifest under `provenance/`, and writes the canonical Cowork `runtime.json`. On `win-x86`, Git is replaced with the pinned MinGit busybox archive unless you pass `--no-mingit`.

No source skill or plugin tree is copied. Marketplace skills consume this runtime through the environment contract below; the marketplace owns their instructions and helper scripts.

Build and verify the release:

```powershell
bun run build -- --runtime payloads/win-x86 --asset win-x86
bun run verify -- --runtime payloads/win-x86 --deep --execute
```

The build creates:

```text
dist/cowork-runtime-win-x86.zip
dist/cowork-runtime-win-x86.zip.sha256
```

## Build the macOS ARM64 payload

Build on Apple Silicon using the native `darwin-arm64` reference runtime. The platform-specific plan copies only the native tools that Cowork ships:

```bash
bun install --frozen-lockfile
bun run stage -- \
  --source "$HOME/.cache/codex-runtimes/codex-primary-runtime" \
  --asset macos-arm64 \
  --version 2026-06-22 \
  --component-plan recipes/macos-arm64/runtime-components.json \
  --force
bun run verify -- --runtime payloads/macos-arm64 --deep --execute
bun run build -- --runtime payloads/macos-arm64 --asset macos-arm64
```

The executable verification imports the managed Node and Python stacks, checks pnpm, Git, and libheif, and confirms native Mach-O architecture. Staging also rejects broken or escaping symlinks and safely normalizes relocatable sibling links from upstream payloads.

The build creates `dist/cowork-runtime-macos-arm64.zip` and its `.sha256` sidecar.

Production signing can remain isolated in GitHub. Sign the locally staged payload
with a disposable staging key, upload the ZIP, checksum, and staging public key to
a private draft release named `runtime-staging-macos-arm64-<version>`, then dispatch
the **Publish macOS Runtime** workflow. It verifies the staging signature and exact
tree, re-seals with the repository production key, runs native executable and clean
install checks, publishes without clobbering existing assets, verifies the public
download path, and deletes the private staging release.

## Derive a release from a published one

`derive` makes a new version from a published runtime without a source payload. It verifies the published signature and tree, copies them, deletes LibreOffice, Poppler, and `pdf2image`, and signs the result as a new version:

```bash
bun src/cli.ts derive \
  --source ~/.cowork/runtime/2026-06-22 \
  --destination payloads/macos-arm64 \
  --version YYYY-MM-DD
```

Everything else stays as it was published. On Windows, the Visual C++ libraries that Poppler's directory used to supply are added next to the module that needs them. The **Publish Derived Runtime** workflow does this for Windows and macOS with the production key, runs both results from a clean install, and publishes them together. See [Release and rollback](docs/releasing-and-rollback.md#derive-from-a-published-release).

## Test the installer locally

Use a temporary home first:

```powershell
bun src/cli.ts install `
  --archive dist/cowork-runtime-win-x86.zip `
  --checksum dist/cowork-runtime-win-x86.zip.sha256 `
  --home "$env:TEMP\cowork-runtime-smoke"

bun src/cli.ts verify `
  --runtime "$env:TEMP\cowork-runtime-smoke\.cowork\runtime\2026-06-22" `
  --deep `
  --execute
```

Install to the real Cowork home by omitting `--home`.

On macOS, use an isolated home such as `$TMPDIR/cowork-runtime-smoke` and the `cowork-runtime-macos-arm64` asset names, then run the same deep executable verification against its installed `2026-06-22` directory.

## Publish a GitHub release

Once this repository has a GitHub remote and the ZIP has passed the local install smoke test:

```powershell
gh release create runtime-2026-06-22 `
  dist/cowork-runtime-win-x86.zip `
  dist/cowork-runtime-win-x86.zip.sha256 `
  --title "Cowork Runtime 2026-06-22" `
  --notes "Windows x86-64 runtime; Windows ARM64 uses x64 emulation."
```

During private release preparation only, before any consumer can have installed the asset, a corrected upload can be replaced with:

```powershell
gh release upload runtime-2026-06-22 `
  dist/cowork-runtime-win-x86.zip `
  dist/cowork-runtime-win-x86.zip.sha256 `
  --clobber
```

After distribution, never clobber published bytes. Publish a new date version instead. See [Release and rollback](docs/releasing-and-rollback.md).

## Download from the harness or CLI

In `agent-coworker`, the Rust `crates/cowork-env` crate implements release selection, download, safe extraction, verification, activation, and environment construction natively. This repository's reusable TypeScript library (`src/index.ts`) and standalone CLI (`src/cli.ts`) provide the matching contract implementation for local smoke tests and maintainer workflows:

```powershell
bun src/cli.ts download `
  --repo owner/cowork-runtime `
  --version 2026-06-22
```

The runtime environment exposes a single namespace:

```text
COWORK_RUNTIME_DIR
COWORK_RUNTIME_VERSION
COWORK_RUNTIME_ASSET
COWORK_RUNTIME_BIN
COWORK_RUNTIME_NODE
COWORK_RUNTIME_PYTHON
COWORK_RUNTIME_GIT
COWORK_RUNTIME_NODE_MODULES
COWORK_RUNTIME_NODE_RESOLVER
```

It also prepares `PATH`, exposes both the top-level and pnpm-hoisted package closure through `NODE_PATH`, and adds a Node `--import` resolver hook so marketplace skill builders in writable scratch directories can directly import managed packages such as `@oai/artifact-tool`.

Releases up to `2026-06-22` also set `COWORK_RUNTIME_SOFFICE`, `COWORK_RUNTIME_LIBREOFFICE_DIR`, `COWORK_RUNTIME_LIBREOFFICE_BINARY`, and `COWORK_RUNTIME_POPPLER_BIN`. Treat all four as optional.

## Skills marketplace boundary

The runtime and skills have independent release lifecycles:

- the app downloads this platform runtime into `~/.cowork/runtime/<date>`;
- the app downloads authoritative plugins and skills from the Cowork skills marketplace into the normal project or user plugin roots;
- plugin discovery never scans the runtime directory;
- updating the runtime cannot replace skill content, and updating a skill cannot replace runtime binaries.

Marketplace helpers that need package locations use `COWORK_RUNTIME_NODE_MODULES`; they must not reach into a Codex cache or assume a mutable compatibility directory.

## Office and PDF files

Releases up to `2026-06-22` contain a private LibreOffice, a headless `soffice` launcher, Poppler, and `pdf2image`. Cowork versions before native Office support need them and pin that release, so it must stay published.

Later releases contain none of them. `stage` leaves them out even when the source payload has them, and `verify` still checks them in releases that declare them.

## Safety properties

- The archive SHA-256 is verified before extraction.
- A schema-2 Ed25519 signature authenticates the exact extracted file tree; schema-1 runtimes are diagnostics-only.
- Complete-tree verification runs before installation, entrypoints are re-hashed before use, and consumer mutation watchers invalidate cached component trust.
- ZIP entries are bounded by count and unpacked size.
- Absolute paths, traversal paths, duplicate paths, unsafe links, and special filesystem entries are rejected.
- Installation uses a staging directory and atomic promotion.
- The source payload is never modified.
- Runtime binaries and release ZIPs are not committed to Git.

Run `bun run check` for the typecheck and deterministic test suite.
