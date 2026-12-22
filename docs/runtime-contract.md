# Runtime contract

This is the compatibility boundary between the runtime repository and consumers such as agent-coworker.

## Release shape

One GitHub release represents one date version:

```text
tag: runtime-YYYY-MM-DD

cowork-runtime-win-x86.zip
cowork-runtime-win-x86.zip.sha256
cowork-runtime-macos-x86.zip
cowork-runtime-macos-x86.zip.sha256
cowork-runtime-macos-arm64.zip
cowork-runtime-macos-arm64.zip.sha256
cowork-runtime-linux-x86.zip
cowork-runtime-linux-x86.zip.sha256
cowork-runtime-linux-arm64.zip
cowork-runtime-linux-arm64.zip.sha256
```

Only assets that have actually been built and verified should be attached. Missing platform assets are preferable to placeholders.

Asset filenames remain stable across releases. The release tag supplies the version.

## Host mapping

| Runtime asset ID | Compatible hosts | Current state |
| --- | --- | --- |
| `win-x86` | `win32-x64`, `win32-arm64` | Implemented. ARM64 uses x64 emulation. |
| `macos-x86` | `darwin-x64` | Reserved for platform bring-up. |
| `macos-arm64` | `darwin-arm64` | Implemented as a native Apple Silicon payload. |
| `linux-x86` | `linux-x64` | Reserved for platform bring-up. |
| `linux-arm64` | `linux-arm64` | Reserved for platform bring-up. |

Despite its product-facing `x86` label, `win-x86` and the other `*-x86` assets are x86-64 payloads, not 32-bit binaries.

Host selection is implemented in [`src/platform.ts`](../src/platform.ts). Unsupported platform/architecture pairs fail closed.

## Archive layout

```text
runtime.json
runtime-integrity.json
runtime-integrity.sig
provenance/
  codex-primary-runtime.json
cowork/
  node-resolver/
dependencies/
  bin/
  node/
  python/
  native/
```

The layout is relocatable. Launchers and resolver hooks derive paths from their own location or from manifest paths; they must not contain the staging machine's absolute paths.

## Manifest

Trusted runtimes use `runtime.json` `schemaVersion: 2`. Schema 1 remains readable for diagnostics and migration messages but must never be executed. Schema 2 contains:

| Field | Meaning |
| --- | --- |
| `version` | ISO release date used as the install directory name. |
| `asset` | Runtime asset ID used for host compatibility. |
| `assetFileName` | Stable GitHub release filename. |
| `compatibleHosts` | Explicit `platform-arch` allowlist. |
| `source` | Source payload kind, version, platform, and architecture. |
| `components` | Strategy and provenance for each assembled component. |
| `versions` | Human-readable Node, Python, and package-manager versions. |
| `paths` | POSIX-style relative paths to runtime entrypoints. |
| `payload` | Expected file count and unpacked byte count for deep verification. |
| `integrity` | Ed25519 key ID plus the fixed integrity-manifest and signature filenames. |

`runtime-integrity.json` is signed over its exact canonical bytes. It records every payload file and symlink, size, SHA-256, and the closure associated with every component and public entrypoint. Insertions, deletions, replacements, signature changes, and unsafe symlinks all fail verification.

All manifest paths are normalized relative paths. Absolute paths, backslashes, and traversal are rejected.

Changing field meaning or removing a required field requires a new manifest schema version and a coordinated consumer update. Adding an optional field does not.

## Installation and activation

An archive is installed as follows:

1. Hash the downloaded ZIP and compare it with the `.sha256` asset.
2. Extract into `~/.cowork/runtime/.staging-<uuid>` with containment and size limits.
3. Parse `runtime.json`, require schema 2, verify the Ed25519 signature against an application-pinned public key, check the exact tree, and check host compatibility.
4. Atomically rename the staging directory to `~/.cowork/runtime/YYYY-MM-DD`.
5. Write `~/.cowork/runtime/current.json` to activate it.

Installed versions are immutable. Activation changes the pointer; it does not rewrite an installed runtime.

## Environment contract

Consumers call `buildRuntimeEnv()` and pass the returned environment only to tool processes that need runtime access.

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

The result also prepends runtime entrypoints to `PATH`, prepends both the top-level package tree and `.pnpm/node_modules` hoisted closure to `NODE_PATH`, adds the Cowork resolver through `NODE_OPTIONS=--import=...`, and forces `PYTHONDONTWRITEBYTECODE=1`.

Marketplace skill helpers use `COWORK_RUNTIME_NODE_MODULES` to find supplied packages. The runtime does not contain or patch skill files, and consumers must never use the runtime as a plugin discovery root.

Do not mutate global `process.env` as the integration mechanism. Construct a per-turn or per-child-process environment so unrelated server and provider processes do not inherit the artifact toolchain accidentally.

## Verification levels

- Integrity verification authenticates the signed manifest and recomputes the exact file set, file types, sizes, and SHA-256 hashes.
- Deep verification additionally recomputes payload file count and unpacked bytes before and after executable probes.
- Executable verification launches Node, Python, and pnpm; imports the Python packages, `@oai/artifact-tool`, and the public managed Node packages; and checks Git and libheif.
- macOS executable verification also confirms the required Mach-O architecture after relocation.
- For releases that declare them, executable verification also checks Poppler, a real HTML-to-PDF conversion, and LibreOffice's Developer ID signatures.

A release requires all three on the target host.

## Office and PDF files

Cowork opens, edits, renders, and converts Word, Excel, PowerPoint, and PDF files in its own code. Runtimes after `2026-06-22` therefore contain no LibreOffice, no `soffice` launcher, no Poppler, and no `pdf2image`.

The manifest paths `soffice`, `libreOffice`, `libreOfficeBinary`, `pdfinfo`, `pdftoppm`, and `popplerBin`, the version `libreOffice`, and the matching `COWORK_RUNTIME_*` variables are optional. They exist only in releases up to `2026-06-22`. Consumers must not require them, and must not search the host for a replacement.

Those older releases stay supported for Cowork versions that pin them. Their `soffice` launcher accepts only conversion, text-output, version, and help operations, and their private LibreOffice directory stays off `PATH`.
