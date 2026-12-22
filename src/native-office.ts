import fs from "node:fs/promises";
import path from "node:path";

import type { CoworkRuntimeManifest } from "./types";

/**
 * Cowork reads, edits, renders, and converts Office and PDF files in its own code. The runtime
 * therefore ships no LibreOffice, no Poppler, and no Python wrapper around Poppler. Source payloads
 * and releases up to 2026-06-22 still contain them.
 */
export const REMOVED_CONVERTER_PATHS = [
  "cowork/headless-soffice",
  "dependencies/libreoffice",
  "dependencies/native/libreoffice-headless",
  "dependencies/native/poppler",
  "dependencies/bin/soffice",
  "dependencies/bin/soffice.exe",
  "dependencies/bin/soffice.pdb",
  "dependencies/bin/pdfinfo",
  "dependencies/bin/pdfinfo.cmd",
  "dependencies/bin/pdftoppm",
  "dependencies/bin/pdftoppm.cmd",
] as const;

const REMOVED_COMPONENT_IDS = new Set([
  "headless-soffice-launcher",
  "libreoffice-headless",
  "native-poppler",
]);

const NATIVE_TOOLS_NOTE =
  "Platform-native Git, libheif, and jxrlib payloads are copied until each has a Cowork-owned fetch/build recipe.";

/** `pdf2image` only calls Poppler's command-line tools, so it cannot work without them. */
const PDF2IMAGE_ENTRY = /^pdf2image(?:-[^/]+\.dist-info)?$/;

const VISUAL_CPP_RUNTIME = ["msvcp140.dll", "vcruntime140.dll", "vcruntime140_1.dll"] as const;

async function sitePackageDirectories(runtimeDir: string): Promise<string[]> {
  const python = path.join(runtimeDir, "dependencies", "python");
  const directories = [path.join(python, "Lib", "site-packages")];
  const versions = await fs.readdir(path.join(python, "lib")).catch(() => []);
  for (const version of versions) {
    if (/^python3\.\d+$/.test(version)) {
      directories.push(path.join(python, "lib", version, "site-packages"));
    }
  }
  return directories;
}

/** Deletes the document converters from a payload and returns the relative paths that it deleted. */
export async function removeOfficeConverters(runtimeDir: string): Promise<string[]> {
  const targets = REMOVED_CONVERTER_PATHS.map((relative) =>
    path.join(runtimeDir, ...relative.split("/")),
  );
  for (const directory of await sitePackageDirectories(runtimeDir)) {
    for (const name of await fs.readdir(directory).catch(() => [])) {
      if (PDF2IMAGE_ENTRY.test(name)) targets.push(path.join(directory, name));
    }
  }
  const removed: string[] = [];
  for (const target of targets) {
    if (!(await fs.lstat(target).catch(() => null))) continue;
    await fs.rm(target, { recursive: true, force: true });
    removed.push(path.relative(runtimeDir, target).split(path.sep).join("/"));
  }
  return removed.sort();
}

async function findSkiaDirectories(directory: string): Promise<string[]> {
  const found: string[] = [];
  const visit = async (current: string): Promise<void> => {
    for (const entry of await fs.readdir(current, { withFileTypes: true }).catch(() => [])) {
      if (entry.isDirectory()) await visit(path.join(current, entry.name));
      else if (entry.isFile() && entry.name === "skia.node") found.push(current);
    }
  };
  await visit(directory);
  return found.sort();
}

/**
 * On Windows, `skia.node` in the artifact packages needs the Visual C++ runtime but does not carry
 * it. Poppler's directory was on PATH and held a copy, which hid this on computers without the
 * redistributable. Windows looks next to the module first, so the libraries go there.
 */
export async function placeVisualCppRuntime(runtimeDir: string): Promise<string[]> {
  const source = path.join(runtimeDir, "dependencies", "native", "libheif", "libheif", "bin");
  const directories = [
    ...(await findSkiaDirectories(path.join(runtimeDir, "dependencies", "node"))),
    ...(await findSkiaDirectories(path.join(runtimeDir, "dependencies", "python"))),
  ];
  const placed: string[] = [];
  for (const directory of directories) {
    for (const name of VISUAL_CPP_RUNTIME) {
      const target = path.join(directory, name);
      if (await fs.lstat(target).catch(() => null)) continue;
      await fs.copyFile(path.join(source, name), target);
      placed.push(path.relative(runtimeDir, target).split(path.sep).join("/"));
    }
  }
  return placed;
}

/** The manifest of a payload after `removeOfficeConverters`. */
export function withoutOfficeConverters(manifest: CoworkRuntimeManifest): CoworkRuntimeManifest {
  const { libreOffice: _version, ...versions } = manifest.versions;
  const {
    libreOffice: _root,
    libreOfficeBinary: _binary,
    soffice: _soffice,
    pdfinfo: _pdfinfo,
    pdftoppm: _pdftoppm,
    popplerBin: _popplerBin,
    ...paths
  } = manifest.paths;
  return {
    ...manifest,
    components: manifest.components
      .filter((component) => !REMOVED_COMPONENT_IDS.has(component.id))
      .map((component) =>
        component.id === "native-tools" ? { ...component, note: NATIVE_TOOLS_NOTE } : component,
      ),
    versions,
    paths,
  };
}
