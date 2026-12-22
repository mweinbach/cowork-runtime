import { createHash, createPublicKey } from "node:crypto";
import { constants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";

import {
  RUNTIME_INTEGRITY_MANIFEST_FILE,
  RUNTIME_INTEGRITY_SIGNATURE_FILE,
  type RuntimeKeyMaterial,
  type TrustedRuntimeKeys,
  writeRuntimeIntegrity,
} from "./integrity";
import { readRuntimeManifest, writeRuntimeManifest } from "./manifest";
import {
  placeVisualCppRuntime,
  removeOfficeConverters,
  withoutOfficeConverters,
} from "./native-office";
import { assertRuntimeVersion } from "./platform";
import { isPathInside, payloadStats, verifyRuntime } from "./runtime";
import type { CoworkRuntimeManifest, RuntimeAssetId, RuntimeHost } from "./types";

export const DERIVED_FROM_FILE = "provenance/derived-from.json";

/**
 * Makes a new runtime version from a published one by deleting its document converters. Every other
 * file is copied unchanged, so no source payload is needed. On Windows, the Visual C++ libraries that
 * Poppler's directory used to supply are added next to the module that needs them. The published tree
 * is only read.
 */
export async function deriveRuntime(opts: {
  sourceDir: string;
  destinationDir: string;
  version: string;
  sourceTrustedKeys: TrustedRuntimeKeys;
  signingKey: { keyId: string; privateKey: RuntimeKeyMaterial };
  expectedSourceVersion?: string;
  expectedAsset?: RuntimeAssetId;
  createdAt?: string;
  execute?: boolean;
  host?: RuntimeHost;
  log?: (line: string) => void;
}): Promise<{ manifest: CoworkRuntimeManifest; removed: string[] }> {
  assertRuntimeVersion(opts.version);
  const sourceDir = path.resolve(opts.sourceDir);
  const destinationDir = path.resolve(opts.destinationDir);
  if (isPathInside(sourceDir, destinationDir) || isPathInside(destinationDir, sourceDir)) {
    throw new Error("Source and destination runtime directories must not contain one another.");
  }
  if (await fs.lstat(destinationDir).catch(() => null)) {
    throw new Error(`Destination already exists: ${destinationDir}.`);
  }

  const source = await readRuntimeManifest(sourceDir);
  if (opts.expectedSourceVersion && source.version !== opts.expectedSourceVersion) {
    throw new Error(
      `Runtime version ${source.version} does not match expected ${opts.expectedSourceVersion}.`,
    );
  }
  if (opts.expectedAsset && source.asset !== opts.expectedAsset) {
    throw new Error(`Runtime asset ${source.asset} does not match expected ${opts.expectedAsset}.`);
  }
  if (opts.version <= source.version) {
    throw new Error(`Derived version ${opts.version} must be later than ${source.version}.`);
  }
  const sourceVerification = await verifyRuntime({
    runtimeDir: sourceDir,
    deep: true,
    trustedKeys: opts.sourceTrustedKeys,
  });
  if (!sourceVerification.ok) {
    throw new Error(
      `Refusing to derive from an unverified runtime:\n${sourceVerification.errors.join("\n")}`,
    );
  }

  opts.log?.(`Copying ${source.asset} ${source.version} to ${destinationDir}`);
  try {
    await fs.cp(sourceDir, destinationDir, {
      recursive: true,
      dereference: false,
      preserveTimestamps: true,
      verbatimSymlinks: true,
      mode: constants.COPYFILE_FICLONE,
    });
    const removed = await removeOfficeConverters(destinationDir);
    if (removed.length === 0) {
      throw new Error(`Runtime ${source.version} has no document converters to remove.`);
    }
    for (const entry of removed) opts.log?.(`Removed ${entry}`);
    const added = source.asset === "win-x86" ? await placeVisualCppRuntime(destinationDir) : [];
    for (const entry of added) opts.log?.(`Added ${entry}`);

    const sourceIntegrity = await fs.readFile(path.join(sourceDir, RUNTIME_INTEGRITY_MANIFEST_FILE));
    await fs.writeFile(
      path.join(destinationDir, ...DERIVED_FROM_FILE.split("/")),
      `${JSON.stringify(
        {
          version: source.version,
          asset: source.asset,
          integritySha256: createHash("sha256").update(sourceIntegrity).digest("hex"),
          removed,
          added,
        },
        null,
        2,
      )}\n`,
      "utf8",
    );

    const stripped = withoutOfficeConverters(source);
    const manifest: CoworkRuntimeManifest = {
      ...stripped,
      schemaVersion: 2,
      version: opts.version,
      createdAt: opts.createdAt ?? new Date().toISOString(),
      components: [
        ...stripped.components.filter((component) => component.path !== DERIVED_FROM_FILE),
        {
          id: "derived-release",
          strategy: "generated",
          path: DERIVED_FROM_FILE,
          note: `Copied from the signed ${source.version} release without its document converters.`,
        },
      ],
      payload: await payloadStats(destinationDir),
      integrity: {
        algorithm: "Ed25519",
        keyId: opts.signingKey.keyId,
        manifest: RUNTIME_INTEGRITY_MANIFEST_FILE,
        signature: RUNTIME_INTEGRITY_SIGNATURE_FILE,
      },
    };
    await writeRuntimeManifest(destinationDir, manifest);
    await writeRuntimeIntegrity({
      root: destinationDir,
      manifest,
      privateKey: opts.signingKey.privateKey,
    });
    const publicKey = createPublicKey(opts.signingKey.privateKey).export({
      format: "pem",
      type: "spki",
    });
    const verification = await verifyRuntime({
      runtimeDir: destinationDir,
      deep: true,
      execute: opts.execute !== false,
      host: opts.host,
      trustedKeys: { [opts.signingKey.keyId]: publicKey },
    });
    if (!verification.ok) {
      throw new Error(`Derived runtime failed verification:\n${verification.errors.join("\n")}`);
    }
    return { manifest, removed };
  } catch (error) {
    await fs.rm(destinationDir, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
}
