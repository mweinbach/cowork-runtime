import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";

import yauzl, { type Entry, type ZipFile } from "yauzl";

import { pruneHeadlessLibreOffice } from "./libreoffice";
import type { RuntimeAssetId } from "./types";

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const MINGIT_RECIPE = path.join(PROJECT_ROOT, "recipes", "win-x86", "mingit.json");

/** Runtime imports do not load these. Type packages and the browser/OCR stacks are dev weight. */
export const DROPPED_NODE_PACKAGES = [
  "playwright",
  "playwright-core",
  "tesseract.js",
  "tesseract.js-core",
  "@types/node",
  "undici-types",
] as const;

const PACKAGE_NAME = /^(?:@[A-Za-z0-9._-]+\/)?[A-Za-z0-9._-]+$/;
const POPPLER_TOOLS = new Set(["pdfinfo.exe", "pdftoppm.exe", "pdfinfo", "pdftoppm"]);
const PYTHON_STDLIB_REMOVALS = ["tcl", "Lib/idlelib", "Lib/tkinter", "Lib/turtledemo", "lib/tkinter"];
const POPPLER_JUNK = [
  "include",
  "pkgconfig",
  "Library/include",
  "Library/lib",
  "Library/pkgconfig",
  "Library/share",
  "Library/etc",
];

const DAEMON_LAUNCH_MARKER = "Cowork runtime node";
const DAEMON_WINDOWS_LAUNCH = `        if os.name == "nt":
            daemon_binary = bin_dir / "artifact_tool_rpc_daemon.exe"
            daemon_script = bin_dir / "artifact_tool_rpc_daemon.js"
            if daemon_binary.is_file() and daemon_script.is_file():
                return [str(daemon_binary), str(daemon_script)]
            return None`;
const DAEMON_WINDOWS_REPLACEMENT = `        if os.name == "nt":
            daemon_script = bin_dir / "artifact_tool_rpc_daemon.js"
            if not daemon_script.is_file():
                return None
            # Cowork runtime node: the bundled exe duplicates dependencies/node.
            for candidate in _cowork_runtime_node_candidates(bin_dir):
                if candidate.is_file():
                    return [str(candidate), str(daemon_script)]
            daemon_binary = bin_dir / "artifact_tool_rpc_daemon.exe"
            if daemon_binary.is_file():
                return [str(daemon_binary), str(daemon_script)]
            return None`;
const DAEMON_CANDIDATE_HELPER = `def _cowork_runtime_node_candidates(bin_dir: object) -> list[Path]:
    candidates: list[Path] = []
    env_node = os.environ.get("COWORK_RUNTIME_NODE")
    if env_node:
        candidates.append(Path(env_node))
    try:
        current = Path(str(bin_dir)).resolve()
    except Exception:
        return candidates
    relatives = (
        Path("node") / "bin" / "node.exe",
        Path("node") / "bin" / "node",
    )
    for parent in current.parents:
        for relative in relatives:
            candidates.append(parent / relative)
        if parent.name == "dependencies":
            break
    return candidates


`;

export type MinGitRecipe = {
  version: string;
  fileName: string;
  url: string;
  sha256: string;
};

export type SlimResult = {
  installedMinGit: boolean;
  minGitVersion: string | null;
  popplerPruned: boolean;
  daemonRetargeted: boolean;
};

type PackageCopy = {
  name: string;
  version: string;
  dir: string;
  bytes: number;
  topLevel: boolean;
  dependencies: string[];
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function readPackageMeta(
  dir: string,
): Promise<{ name: string; version: string; dependencies: string[] } | null> {
  const raw = await fs.readFile(path.join(dir, "package.json"), "utf8").catch(() => null);
  if (!raw) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    return null;
  }
  if (!isRecord(parsed) || typeof parsed.name !== "string" || typeof parsed.version !== "string") {
    return null;
  }
  if (!PACKAGE_NAME.test(parsed.name)) return null;
  const dependencies = new Set<string>();
  for (const field of ["dependencies", "optionalDependencies", "peerDependencies"] as const) {
    const block = parsed[field];
    if (!isRecord(block)) continue;
    for (const name of Object.keys(block)) {
      if (PACKAGE_NAME.test(name)) dependencies.add(name);
    }
  }
  return { name: parsed.name, version: parsed.version, dependencies: [...dependencies] };
}

async function packageBytes(dir: string): Promise<number> {
  let total = 0;
  const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (entry.name === "node_modules") continue;
    const child = path.join(dir, entry.name);
    if (entry.isDirectory()) total += await packageBytes(child);
    else if (entry.isFile()) total += (await fs.lstat(child)).size;
  }
  return total;
}

function isTopLevelPackage(nodeModules: string, dir: string): boolean {
  const relative = path.relative(nodeModules, dir);
  if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) return false;
  const parts = relative.split(path.sep);
  return parts.length === 1 || (parts.length === 2 && parts[0]?.startsWith("@") === true);
}

async function eachDirectPackage(
  nodeModulesDir: string,
  visit: (dir: string) => Promise<void>,
): Promise<void> {
  const entries = await fs.readdir(nodeModulesDir, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name === ".bin" || entry.name === ".pnpm") continue;
    const candidate = path.join(nodeModulesDir, entry.name);
    if (entry.name.startsWith("@")) {
      const scoped = await fs.readdir(candidate, { withFileTypes: true }).catch(() => []);
      for (const child of scoped) {
        if (child.isDirectory()) await visit(path.join(candidate, child.name));
      }
    } else {
      await visit(candidate);
    }
  }
}

async function collectPackageCopies(nodeModules: string): Promise<PackageCopy[]> {
  const copies: PackageCopy[] = [];
  const seen = new Set<string>();
  const visit = async (dir: string): Promise<void> => {
    const key = path.resolve(dir);
    if (seen.has(key)) return;
    seen.add(key);
    const meta = await readPackageMeta(dir);
    if (!meta) return;
    copies.push({
      ...meta,
      dir,
      bytes: await packageBytes(dir),
      topLevel: isTopLevelPackage(nodeModules, dir),
    });
    await eachDirectPackage(path.join(dir, "node_modules"), visit);
  };

  await eachDirectPackage(nodeModules, visit);
  const pnpmDir = path.join(nodeModules, ".pnpm");
  const stores = await fs.readdir(pnpmDir, { withFileTypes: true }).catch(() => []);
  for (const store of stores) {
    if (!store.isDirectory()) continue;
    const inner =
      store.name === "node_modules"
        ? path.join(pnpmDir, "node_modules")
        : path.join(pnpmDir, store.name, "node_modules");
    await eachDirectPackage(inner, visit);
  }
  return copies;
}

function chooseKeepSet(copies: PackageCopy[]): Map<string, PackageCopy> {
  const dropped = new Set<string>(DROPPED_NODE_PACKAGES);
  const best = new Map<string, PackageCopy>();
  const dependencies = new Map<string, string[]>();
  for (const copy of copies) {
    const current = best.get(copy.name);
    const better =
      !current ||
      copy.bytes > current.bytes ||
      (copy.bytes === current.bytes && copy.topLevel && !current.topLevel);
    if (!better) continue;
    best.set(copy.name, copy);
    dependencies.set(copy.name, copy.dependencies);
  }

  const keep = new Map<string, PackageCopy>();
  const queue = copies.filter((copy) => copy.topLevel && !dropped.has(copy.name)).map((copy) => copy.name);
  while (queue.length > 0) {
    const name = queue.pop();
    if (!name || dropped.has(name) || keep.has(name)) continue;
    const chosen = best.get(name);
    if (!chosen) continue;
    keep.set(name, chosen);
    for (const dependency of dependencies.get(name) ?? []) queue.push(dependency);
  }
  return keep;
}

async function copyPackagePayload(source: string, destination: string): Promise<void> {
  await fs.rm(destination, { recursive: true, force: true });
  await fs.mkdir(path.dirname(destination), { recursive: true });
  await fs.cp(source, destination, {
    recursive: true,
    filter: (candidate) => path.basename(candidate) !== "node_modules",
  });
}

async function removeNestedDuplicates(
  packageDir: string,
  keep: Map<string, PackageCopy>,
): Promise<void> {
  const nestedRoot = path.join(packageDir, "node_modules");
  if (!(await pathExists(nestedRoot))) return;
  await eachDirectPackage(nestedRoot, async (dir) => {
    const meta = await readPackageMeta(dir);
    if (!meta) return;
    const hoisted = keep.get(meta.name);
    if (!hoisted || hoisted.version === meta.version) {
      await fs.rm(dir, { recursive: true, force: true });
      return;
    }
    await removeNestedDuplicates(dir, keep);
  });
  const scopes = await fs.readdir(nestedRoot, { withFileTypes: true }).catch(() => []);
  for (const entry of scopes) {
    if (!entry.isDirectory() || !entry.name.startsWith("@")) continue;
    const scopeDir = path.join(nestedRoot, entry.name);
    const children = await fs.readdir(scopeDir).catch(() => ["kept"]);
    if (children.length === 0) await fs.rm(scopeDir, { recursive: true, force: true });
  }
  const remaining = await fs.readdir(nestedRoot).catch(() => ["kept"]);
  if (remaining.length === 0) await fs.rm(nestedRoot, { recursive: true, force: true });
}

async function pathExists(target: string): Promise<boolean> {
  return (await fs.lstat(target).catch(() => null)) !== null;
}

export async function dedupeNodeModules(nodeModules: string): Promise<number> {
  if (!(await pathExists(nodeModules))) return 0;
  const copies = await collectPackageCopies(nodeModules);
  if (copies.length === 0) return 0;
  const keep = chooseKeepSet(copies);
  let removed = 0;
  const staging = await fs.mkdtemp(path.join(os.tmpdir(), "cowork-node-hoist-"));
  try {
    for (const [name, chosen] of keep) {
      await copyPackagePayload(chosen.dir, path.join(staging, ...name.split("/")));
    }
    if (await pathExists(path.join(nodeModules, ".pnpm"))) {
      await fs.rm(path.join(nodeModules, ".pnpm"), { recursive: true, force: true });
      removed += 1;
    }
    for (const name of keep.keys()) {
      const destination = path.join(nodeModules, ...name.split("/"));
      await fs.rm(destination, { recursive: true, force: true });
      await fs.mkdir(path.dirname(destination), { recursive: true });
      await fs.cp(path.join(staging, ...name.split("/")), destination, { recursive: true });
    }
  } finally {
    await fs.rm(staging, { recursive: true, force: true });
  }

  await eachDirectPackage(nodeModules, async (dir) => {
    const meta = await readPackageMeta(dir);
    if (!meta) return;
    if (!keep.has(meta.name)) {
      await fs.rm(dir, { recursive: true, force: true });
      removed += 1;
      return;
    }
    await removeNestedDuplicates(dir, keep);
  });

  const scopes = await fs.readdir(nodeModules, { withFileTypes: true }).catch(() => []);
  for (const entry of scopes) {
    if (!entry.isDirectory() || !entry.name.startsWith("@") || entry.name === ".pnpm") continue;
    const scopeDir = path.join(nodeModules, entry.name);
    const children = await fs.readdir(scopeDir).catch(() => ["kept"]);
    if (children.length === 0) await fs.rm(scopeDir, { recursive: true, force: true });
  }
  return removed;
}

function referencedLibraries(file: Buffer, siblingDlls: Set<string>): string[] {
  const text = file.toString("latin1").toLowerCase();
  const hits: string[] = [];
  for (const name of siblingDlls) {
    if (text.includes(name)) hits.push(name);
  }
  return hits;
}

async function prunePopplerBin(binDir: string): Promise<boolean> {
  const entries = await fs.readdir(binDir, { withFileTypes: true }).catch(() => []);
  const binaries = entries.filter(
    (entry) => entry.isFile() && /\.(?:dll|exe)$/i.test(entry.name),
  );
  if (!binaries.some((entry) => POPPLER_TOOLS.has(entry.name.toLowerCase()))) return false;
  const byLower = new Map(binaries.map((entry) => [entry.name.toLowerCase(), entry.name]));
  const dlls = new Set(
    [...byLower.keys()].filter((name) => name.endsWith(".dll")),
  );
  const keep = new Set<string>();
  const queue = [...byLower.keys()].filter((name) => POPPLER_TOOLS.has(name));
  while (queue.length > 0) {
    const name = queue.pop();
    if (!name || keep.has(name)) continue;
    const actual = byLower.get(name);
    if (!actual) continue;
    keep.add(name);
    const bytes = await fs.readFile(path.join(binDir, actual));
    for (const dependency of referencedLibraries(bytes, dlls)) {
      if (!keep.has(dependency)) queue.push(dependency);
    }
  }
  await Promise.all(
    binaries
      .filter((entry) => !keep.has(entry.name.toLowerCase()))
      .map((entry) => fs.rm(path.join(binDir, entry.name), { force: true })),
  );
  return true;
}

export async function prunePoppler(popplerRoot: string): Promise<boolean> {
  if (!(await pathExists(popplerRoot))) return false;
  let pruned = false;
  const visit = async (dir: string): Promise<void> => {
    const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const child = path.join(dir, entry.name);
      if (entry.name.toLowerCase() === "bin") pruned = (await prunePopplerBin(child)) || pruned;
      else await visit(child);
    }
  };
  await visit(popplerRoot);
  if (!pruned) return false;
  await Promise.all(
    POPPLER_JUNK.map((relative) =>
      fs.rm(path.join(popplerRoot, ...relative.split("/")), { recursive: true, force: true }),
    ),
  );
  return true;
}

export async function prunePythonStdlib(pythonRoot: string): Promise<void> {
  await Promise.all(
    PYTHON_STDLIB_REMOVALS.map((relative) =>
      fs.rm(path.join(pythonRoot, ...relative.split("/")), { recursive: true, force: true }),
    ),
  );
}

function withOriginalNewlines(original: string, text: string): string {
  return original.includes("\r\n") ? text.replace(/\n/g, "\r\n") : text;
}

export function retargetDaemonSource(source: string): string {
  const normalized = source.replace(/\r\n/g, "\n");
  if (normalized.includes(DAEMON_LAUNCH_MARKER)) return source;
  if (!normalized.includes(DAEMON_WINDOWS_LAUNCH)) {
    throw new Error(
      "artifact_tool_v2 daemon.py no longer matches the known Windows launcher; refusing to drop artifact_tool_rpc_daemon.exe.",
    );
  }
  let patched = normalized.replace(DAEMON_WINDOWS_LAUNCH, DAEMON_WINDOWS_REPLACEMENT);
  if (!patched.includes("def _cowork_runtime_node_candidates")) {
    patched = patched.replace("def _get_daemon_command()", `${DAEMON_CANDIDATE_HELPER}def _get_daemon_command()`);
  }
  return withOriginalNewlines(source, patched);
}

async function findDaemonScripts(pythonRoot: string): Promise<string[]> {
  const matches: string[] = [];
  const visit = async (dir: string, depth: number): Promise<void> => {
    if (depth > 6) return;
    const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      const candidate = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === "artifact_tool_v2") {
          const script = path.join(candidate, "rpc", "daemon.py");
          if (await pathExists(script)) matches.push(script);
          continue;
        }
        await visit(candidate, depth + 1);
      }
    }
  };
  await visit(pythonRoot, 0);
  return matches;
}

export async function retargetArtifactDaemon(pythonRoot: string): Promise<boolean> {
  const scripts = await findDaemonScripts(pythonRoot);
  let changed = false;
  for (const script of scripts) {
    const original = await fs.readFile(script, "utf8");
    const patched = retargetDaemonSource(original);
    if (patched !== original) {
      await fs.writeFile(script, patched, "utf8");
      changed = true;
    }
    const exe = path.join(path.dirname(script), "..", "bin", "artifact_tool_rpc_daemon.exe");
    if (await pathExists(exe)) {
      await fs.rm(exe, { force: true });
      changed = true;
    }
  }
  return changed;
}

export function parseMinGitRecipe(value: unknown): MinGitRecipe {
  if (!isRecord(value)) throw new Error("MinGit recipe must be an object.");
  const { version, fileName, url, sha256 } = value;
  if (typeof version !== "string" || typeof fileName !== "string" || typeof url !== "string") {
    throw new Error("MinGit recipe needs version, fileName, and url.");
  }
  if (typeof sha256 !== "string" || !/^[0-9a-f]{64}$/.test(sha256)) {
    throw new Error("MinGit recipe sha256 must be a lowercase digest.");
  }
  if (!url.startsWith("https://")) throw new Error("MinGit recipe must use an HTTPS URL.");
  return { version, fileName, url, sha256 };
}

export async function readMinGitRecipe(recipePath = MINGIT_RECIPE): Promise<MinGitRecipe> {
  const raw = await fs.readFile(recipePath, "utf8");
  return parseMinGitRecipe(JSON.parse(raw) as unknown);
}

async function sha256File(filePath: string): Promise<string> {
  const hash = createHash("sha256");
  await pipeline(createReadStream(filePath), hash);
  return hash.digest("hex");
}

function openZip(archivePath: string): Promise<ZipFile> {
  return new Promise((resolve, reject) => {
    yauzl.open(
      archivePath,
      { lazyEntries: true, autoClose: true, decodeStrings: true, strictFileNames: true },
      (error, zipFile) => {
        if (error) reject(error);
        else if (!zipFile) reject(new Error(`Could not open ZIP archive: ${archivePath}`));
        else resolve(zipFile);
      },
    );
  });
}

function openEntryStream(zip: ZipFile, entry: Entry): Promise<NodeJS.ReadableStream> {
  return new Promise((resolve, reject) => {
    zip.openReadStream(entry, (error, stream) => {
      if (error) reject(error);
      else if (!stream) reject(new Error(`Could not read ZIP entry: ${entry.fileName}`));
      else resolve(stream);
    });
  });
}

function safeZipEntry(name: string): string {
  const normalized = name.replaceAll("\\", "/");
  if (
    !normalized ||
    normalized.startsWith("/") ||
    normalized.split("/").includes("..") ||
    normalized.includes("\0")
  ) {
    throw new Error(`Unsafe ZIP entry: ${name}`);
  }
  return normalized.endsWith("/") ? normalized.slice(0, -1) : normalized;
}

async function extractZip(archivePath: string, destination: string): Promise<void> {
  await fs.mkdir(destination, { recursive: true });
  const zip = await openZip(archivePath);
  await new Promise<void>((resolve, reject) => {
    let settled = false;
    const fail = (error: unknown) => {
      if (settled) return;
      settled = true;
      zip.close();
      reject(error instanceof Error ? error : new Error(String(error)));
    };
    zip.once("error", fail);
    zip.once("end", () => {
      if (settled) return;
      settled = true;
      resolve();
    });
    zip.on("entry", (entry: Entry) => {
      void (async () => {
        const entryName = safeZipEntry(entry.fileName);
        const target = path.join(destination, ...entryName.split("/"));
        const relative = path.relative(destination, target);
        if (relative.startsWith("..") || path.isAbsolute(relative)) {
          throw new Error(`ZIP entry escapes destination: ${entry.fileName}`);
        }
        if (entry.fileName.endsWith("/")) {
          await fs.mkdir(target, { recursive: true });
        } else {
          await fs.mkdir(path.dirname(target), { recursive: true });
          await pipeline(await openEntryStream(zip, entry), createWriteStream(target, { flags: "wx" }));
        }
        zip.readEntry();
      })().catch(fail);
    });
    zip.readEntry();
  });
}

async function downloadArchive(
  recipe: MinGitRecipe,
  destination: string,
  fetchImpl: typeof fetch,
  log?: (line: string) => void,
): Promise<void> {
  await fs.mkdir(path.dirname(destination), { recursive: true });
  if (await pathExists(destination)) {
    if ((await sha256File(destination)) === recipe.sha256) return;
    await fs.rm(destination, { force: true });
  }
  const partial = `${destination}.partial`;
  await fs.rm(partial, { force: true });
  log?.(`Downloading MinGit ${recipe.version}`);
  const response = await fetchImpl(recipe.url);
  if (!response.ok || !response.body) {
    throw new Error(`GET ${recipe.url} failed with status ${response.status}.`);
  }
  try {
    await pipeline(Readable.fromWeb(response.body as never), createWriteStream(partial));
    const digest = await sha256File(partial);
    if (digest !== recipe.sha256) {
      throw new Error(`MinGit checksum mismatch: expected ${recipe.sha256}, received ${digest}.`);
    }
    await fs.rename(partial, destination);
  } catch (error) {
    await fs.rm(partial, { force: true }).catch(() => {});
    throw error;
  }
}

export async function installPinnedMinGit(opts: {
  gitDir: string;
  recipe?: MinGitRecipe;
  archivePath?: string;
  cacheDir?: string;
  fetchImpl?: typeof fetch;
  log?: (line: string) => void;
}): Promise<string> {
  const recipe = opts.recipe ?? (await readMinGitRecipe());
  const archivePath =
    opts.archivePath ??
    path.join(opts.cacheDir ?? path.join(PROJECT_ROOT, ".cache", "mingit"), recipe.fileName);
  if (!opts.archivePath) {
    await downloadArchive(recipe, archivePath, opts.fetchImpl ?? fetch, opts.log);
  }
  const digest = await sha256File(archivePath);
  if (digest !== recipe.sha256) {
    throw new Error(`MinGit checksum mismatch: expected ${recipe.sha256}, received ${digest}.`);
  }
  const staging = `${opts.gitDir}.mingit-staging`;
  await fs.rm(staging, { recursive: true, force: true });
  try {
    await extractZip(archivePath, staging);
    if (!(await pathExists(path.join(staging, "cmd", "git.exe")))) {
      throw new Error("MinGit archive is missing cmd/git.exe.");
    }
    await fs.rm(opts.gitDir, { recursive: true, force: true });
    await fs.mkdir(path.dirname(opts.gitDir), { recursive: true });
    await fs.rename(staging, opts.gitDir);
  } catch (error) {
    await fs.rm(staging, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
  opts.log?.(`Replaced bundled Git with MinGit ${recipe.version}.`);
  return recipe.version;
}

export async function slimStagedRuntime(opts: {
  runtimeDir: string;
  asset: RuntimeAssetId;
  installMinGit?: boolean;
  minGitArchivePath?: string;
  minGitRecipe?: MinGitRecipe;
  fetchImpl?: typeof fetch;
  log?: (line: string) => void;
}): Promise<SlimResult> {
  const nodeModules = path.join(opts.runtimeDir, "dependencies", "node", "node_modules");
  if (await pathExists(nodeModules)) {
    opts.log?.("Collapsing duplicated Node packages");
    await dedupeNodeModules(nodeModules);
  }
  let daemonRetargeted = false;
  const python = path.join(opts.runtimeDir, "dependencies", "python");
  if (await pathExists(python)) {
    await prunePythonStdlib(python);
    daemonRetargeted = await retargetArtifactDaemon(python);
    if (daemonRetargeted) {
      opts.log?.("Pointed artifact_tool_v2 at the runtime Node and removed its bundled node.exe");
    }
  }
  const office = path.join(opts.runtimeDir, "dependencies", "libreoffice");
  if (await pathExists(office)) await pruneHeadlessLibreOffice(office, opts.asset);

  let popplerPruned = false;
  const poppler = path.join(opts.runtimeDir, "dependencies", "native", "poppler");
  if (await pathExists(poppler)) {
    popplerPruned = await prunePoppler(poppler);
    if (popplerPruned) opts.log?.("Pruned Poppler to the pdfinfo/pdftoppm library closure");
  }

  let installedMinGit = false;
  let minGitVersion: string | null = null;
  if (opts.installMinGit && opts.asset === "win-x86") {
    minGitVersion = await installPinnedMinGit({
      gitDir: path.join(opts.runtimeDir, "dependencies", "native", "git"),
      ...(opts.minGitRecipe ? { recipe: opts.minGitRecipe } : {}),
      ...(opts.minGitArchivePath ? { archivePath: opts.minGitArchivePath } : {}),
      ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
      ...(opts.log ? { log: opts.log } : {}),
    });
    installedMinGit = true;
  }
  return { installedMinGit, minGitVersion, popplerPruned, daemonRetargeted };
}
