import { afterEach, describe, expect, test } from "bun:test";
import { createHash, generateKeyPairSync } from "node:crypto";
import { createWriteStream } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { ZipArchive } from "archiver";

import { pruneHeadlessLibreOffice } from "../src/libreoffice";
import {
  dedupeNodeModules,
  installPinnedMinGit,
  parseMinGitRecipe,
  prunePoppler,
  readMinGitRecipe,
  retargetArtifactDaemon,
  retargetDaemonSource,
} from "../src/slim";
import { stageRuntime } from "../src/runtime";

const temporaryRoots: string[] = [];
const signingKey = (() => {
  const pair = generateKeyPairSync("ed25519", {
    privateKeyEncoding: { format: "pem", type: "pkcs8" },
    publicKeyEncoding: { format: "pem", type: "spki" },
  });
  return { keyId: "slim-test", privateKey: pair.privateKey };
})();

async function tempRoot(label: string): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), `cowork-slim-${label}-`));
  temporaryRoots.push(root);
  return root;
}

async function writeFile(root: string, relative: string, content = "fixture"): Promise<void> {
  const destination = path.join(root, ...relative.split("/"));
  await fs.mkdir(path.dirname(destination), { recursive: true });
  await fs.writeFile(destination, content);
}

function packageJson(name: string, version: string, dependencies: Record<string, string> = {}): string {
  return `${JSON.stringify({ name, version, dependencies }, null, 2)}\n`;
}

afterEach(async () => {
  await Promise.all(
    temporaryRoots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })),
  );
});

describe("runtime payload slimming", () => {
  test("hoists one copy of each kept Node package and drops unused stacks", async () => {
    const root = await tempRoot("node");
    const modules = path.join(root, "node_modules");
    await writeFile(
      modules,
      "docx/package.json",
      packageJson("docx", "1.0.0", { "left-pad": "1.0.0", "@types/node": "1.0.0" }),
    );
    await writeFile(modules, "docx/marker.txt", "small");
    await writeFile(modules, "docx/node_modules/left-pad/package.json", packageJson("left-pad", "1.0.0"));
    await writeFile(modules, "docx/node_modules/left-pad/index.js", "nested");
    await writeFile(
      modules,
      ".pnpm/docx@1.0.0/node_modules/docx/package.json",
      packageJson("docx", "1.0.0", { "left-pad": "1.0.0" }),
    );
    await writeFile(
      modules,
      ".pnpm/docx@1.0.0/node_modules/docx/marker.txt",
      "store copy is the payload we keep because it is the larger tree",
    );
    await writeFile(
      modules,
      ".pnpm/left-pad@1.0.0/node_modules/left-pad/package.json",
      packageJson("left-pad", "1.0.0"),
    );
    await writeFile(modules, ".pnpm/left-pad@1.0.0/node_modules/left-pad/index.js", "hoisted");
    await writeFile(modules, "playwright/package.json", packageJson("playwright", "1.0.0", { "playwright-core": "1.0.0" }));
    await writeFile(modules, "playwright-core/package.json", packageJson("playwright-core", "1.0.0"));
    await writeFile(modules, "@types/node/package.json", packageJson("@types/node", "1.0.0"));
    await writeFile(modules, "pnpm/bin/pnpm.mjs", "launcher");

    await dedupeNodeModules(modules);

    expect(await fs.readFile(path.join(modules, "docx", "marker.txt"), "utf8")).toBe(
      "store copy is the payload we keep because it is the larger tree",
    );
    expect(await fs.readFile(path.join(modules, "left-pad", "index.js"), "utf8")).toBe("hoisted");
    expect(await fs.readFile(path.join(modules, "pnpm", "bin", "pnpm.mjs"), "utf8")).toBe("launcher");
    await expect(fs.stat(path.join(modules, ".pnpm"))).rejects.toThrow();
    await expect(fs.stat(path.join(modules, "playwright"))).rejects.toThrow();
    await expect(fs.stat(path.join(modules, "playwright-core"))).rejects.toThrow();
    await expect(fs.stat(path.join(modules, "@types", "node"))).rejects.toThrow();
    await expect(fs.stat(path.join(modules, "docx", "node_modules"))).rejects.toThrow();
  });

  test("keeps the Poppler tools and the DLLs they name", async () => {
    const root = await tempRoot("poppler");
    const poppler = path.join(root, "poppler");
    await writeFile(poppler, "Library/bin/pdfinfo.exe", "loads helper.dll");
    await writeFile(poppler, "Library/bin/pdftoppm.exe", "loads helper.dll");
    await writeFile(poppler, "Library/bin/helper.dll", "core");
    await writeFile(poppler, "Library/bin/unused.dll", "drop me");
    await writeFile(poppler, "include/unused.h", "header");
    await writeFile(poppler, "share/poppler/cMap/identity", "cmap");

    expect(await prunePoppler(poppler)).toBe(true);
    expect(await fs.readFile(path.join(poppler, "Library", "bin", "helper.dll"), "utf8")).toBe("core");
    expect(await fs.readFile(path.join(poppler, "share", "poppler", "cMap", "identity"), "utf8")).toBe(
      "cmap",
    );
    await expect(fs.stat(path.join(poppler, "Library", "bin", "unused.dll"))).rejects.toThrow();
    await expect(fs.stat(path.join(poppler, "include"))).rejects.toThrow();
  });

  test("strips headless LibreOffice weight and leaves the signed macOS app intact", async () => {
    const root = await tempRoot("office");
    await writeFile(root, "program/soffice.com", "office");
    await writeFile(root, "program/resource/en-US/dialog.mo", "translation");
    await writeFile(root, "program/python-core-3.12.13/lib.py", "python");
    await writeFile(root, "program/classes/uno.jar", "java");
    await writeFile(root, "share/basic/macro.bas", "macro");
    await writeFile(root, "share/config/images_colibre.zip", "icons");

    await pruneHeadlessLibreOffice(root, "macos-arm64");
    expect(await fs.readFile(path.join(root, "program", "resource", "en-US", "dialog.mo"), "utf8")).toBe(
      "translation",
    );

    await pruneHeadlessLibreOffice(root, "win-x86");
    expect(await fs.readFile(path.join(root, "program", "soffice.com"), "utf8")).toBe("office");
    await expect(fs.stat(path.join(root, "program", "resource"))).rejects.toThrow();
    await expect(fs.stat(path.join(root, "program", "python-core-3.12.13"))).rejects.toThrow();
    await expect(fs.stat(path.join(root, "program", "classes"))).rejects.toThrow();
    await expect(fs.stat(path.join(root, "share", "basic"))).rejects.toThrow();
    await expect(fs.stat(path.join(root, "share", "config", "images_colibre.zip"))).rejects.toThrow();
  });

  test("points the artifact daemon at the runtime Node and deletes its exe", async () => {
    const root = await tempRoot("daemon");
    const script = [
      "def _get_daemon_command() -> list[str] | None:",
      "    try:",
      "        bin_dir = files(\"artifact_tool_v2\") / \"bin\"",
      "        if os.name == \"nt\":",
      "            daemon_binary = bin_dir / \"artifact_tool_rpc_daemon.exe\"",
      "            daemon_script = bin_dir / \"artifact_tool_rpc_daemon.js\"",
      "            if daemon_binary.is_file() and daemon_script.is_file():",
      "                return [str(daemon_binary), str(daemon_script)]",
      "            return None",
      "        return None",
      "    except Exception:",
      "        return None",
      "",
    ].join("\n");
    await writeFile(
      root,
      "Lib/site-packages/artifact_tool_v2/rpc/daemon.py",
      script,
    );
    await writeFile(root, "Lib/site-packages/artifact_tool_v2/bin/artifact_tool_rpc_daemon.exe", "node");
    await writeFile(root, "Lib/site-packages/artifact_tool_v2/bin/artifact_tool_rpc_daemon.js", "script");

    expect(await retargetArtifactDaemon(root)).toBe(true);
    const patched = await fs.readFile(
      path.join(root, "Lib", "site-packages", "artifact_tool_v2", "rpc", "daemon.py"),
      "utf8",
    );
    expect(patched).toContain("COWORK_RUNTIME_NODE");
    expect(patched).toContain("def _cowork_runtime_node_candidates");
    expect(retargetDaemonSource(patched)).toBe(patched);
    await expect(
      fs.stat(
        path.join(root, "Lib", "site-packages", "artifact_tool_v2", "bin", "artifact_tool_rpc_daemon.exe"),
      ),
    ).rejects.toThrow();
    expect(
      await fs.readFile(
        path.join(root, "Lib", "site-packages", "artifact_tool_v2", "bin", "artifact_tool_rpc_daemon.js"),
        "utf8",
      ),
    ).toBe("script");
  });

  test("pins MinGit and installs cmd/git.exe from a checked archive", async () => {
    const recipe = await readMinGitRecipe();
    expect(parseMinGitRecipe(recipe)).toEqual(recipe);
    expect(recipe.url).toStartWith("https://github.com/git-for-windows/git/releases/download/");
    expect(recipe.fileName).toBe("MinGit-2.56.0.2-busybox-64-bit.zip");

    const root = await tempRoot("mingit");
    const archive = path.join(root, "mingit.zip");
    const output = createWriteStream(archive);
    const zip = new ZipArchive({ zlib: { level: 0 } });
    const finished = new Promise<void>((resolve, reject) => {
      output.once("close", () => resolve());
      output.once("error", reject);
      zip.once("error", reject);
    });
    zip.pipe(output);
    zip.append("git", { name: "cmd/git.exe" });
    await zip.finalize();
    await finished;
    const sha256 = createHash("sha256").update(await fs.readFile(archive)).digest("hex");
    const gitDir = path.join(root, "git");
    await writeFile(gitDir, "mingw64/bin/old.exe", "old");

    const version = await installPinnedMinGit({
      gitDir,
      archivePath: archive,
      recipe: { ...recipe, sha256 },
    });
    expect(version).toBe(recipe.version);
    expect(await fs.readFile(path.join(gitDir, "cmd", "git.exe"), "utf8")).toBe("git");
    await expect(fs.stat(path.join(gitDir, "mingw64", "bin", "old.exe"))).rejects.toThrow();
  });

  test("stage applies the slim before the payload is signed", async () => {
    const root = await tempRoot("stage");
    const source = path.join(root, "source");
    await writeFile(
      source,
      "runtime.json",
      `${JSON.stringify({
        bundleVersion: "fixture.1",
        targetPlatform: "win32",
        targetArch: "x64",
      })}\n`,
    );
    await writeFile(source, "dependencies/node/bin/node.exe");
    await writeFile(source, "dependencies/node/node_modules/pnpm/bin/pnpm.mjs");
    await writeFile(
      source,
      "dependencies/node/node_modules/@oai/artifact-tool/package.json",
      packageJson("@oai/artifact-tool", "1.0.0"),
    );
    await writeFile(
      source,
      "dependencies/node/node_modules/playwright/package.json",
      packageJson("playwright", "1.0.0"),
    );
    await writeFile(source, "dependencies/python/python.exe");
    await writeFile(source, "dependencies/python/tcl/init.tcl", "tcl");
    await writeFile(source, "dependencies/native/git/cmd/git.exe");
    await writeFile(source, "dependencies/native/poppler/Library/bin/pdfinfo.exe", "loads helper.dll");
    await writeFile(source, "dependencies/native/poppler/Library/bin/pdftoppm.exe", "loads helper.dll");
    await writeFile(source, "dependencies/native/poppler/Library/bin/helper.dll");
    await writeFile(source, "dependencies/native/poppler/Library/bin/unused.dll");
    await writeFile(source, "dependencies/native/poppler/share/poppler/cMap/identity", "cmap");
    await writeFile(source, "dependencies/native/libheif/libheif/bin/heif-convert.exe");
    await writeFile(source, "dependencies/native/jxrlib/jxrlib/bin/JxrDecApp.exe");
    const componentInput = path.join(root, "component-input");
    await writeFile(componentInput, "libreoffice/program/soffice.com");
    await writeFile(componentInput, "libreoffice/program/resource/en-US/dialog.mo", "translation");
    await writeFile(componentInput, "libreoffice/program/python-core-3.12.13/lib.py", "python");
    await writeFile(
      componentInput,
      "libreoffice/cowork-libreoffice.json",
      '{"schemaVersion":1,"version":"26.2.3","asset":"win-x86"}\n',
    );
    const shim = path.join(root, "soffice.exe");
    await fs.writeFile(shim, "shim");

    const staged = path.join(root, "payload");
    await stageRuntime({
      sourceDir: source,
      destinationDir: staged,
      asset: "win-x86",
      version: "2026-06-22",
      componentInputDir: componentInput,
      windowsSofficeShimPath: shim,
      installMinGit: false,
      signingKey,
    });

    await expect(
      fs.stat(path.join(staged, "dependencies", "libreoffice", "program", "resource")),
    ).rejects.toThrow();
    await expect(
      fs.stat(path.join(staged, "dependencies", "libreoffice", "program", "python-core-3.12.13")),
    ).rejects.toThrow();
    await expect(
      fs.stat(path.join(staged, "dependencies", "node", "node_modules", "playwright")),
    ).rejects.toThrow();
    await expect(
      fs.stat(path.join(staged, "dependencies", "native", "poppler", "Library", "bin", "unused.dll")),
    ).rejects.toThrow();
    expect(
      await fs.readFile(
        path.join(staged, "dependencies", "native", "poppler", "share", "poppler", "cMap", "identity"),
        "utf8",
      ),
    ).toBe("cmap");
    await expect(fs.stat(path.join(staged, "dependencies", "python", "tcl"))).rejects.toThrow();
    expect(await fs.readFile(path.join(staged, "dependencies", "libreoffice", "program", "soffice.com"), "utf8"))
      .toBe("fixture");
  });
});
