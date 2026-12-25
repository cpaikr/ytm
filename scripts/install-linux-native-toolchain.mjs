import { appendFile, mkdtemp, readFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { downloadPinned, installCargoTool } from "./pinned-download.mjs";

if (process.platform !== "linux") {
  throw new Error("The pinned Linux native toolchain may only be installed on Linux runners.");
}

const repositoryRoot = resolve(fileURLToPath(new URL("..", import.meta.url)));
const manifest = JSON.parse(await readFile(resolve(repositoryRoot, "native-targets.json"), "utf8"));
const policy = manifest.linuxNativeBuild;
const zigArch = { x64: "x86_64", arm64: "aarch64" }[process.arch];
if (!zigArch) throw new Error(`Unsupported Linux runner architecture ${process.arch}.`);
const archive = policy?.zigArchives?.[zigArch];
if (!archive) throw new Error(`No pinned Zig archive is declared for ${zigArch}.`);
const zigbuildArchive = policy.cargoZigbuildArchives?.[zigArch];
if (!zigbuildArchive) throw new Error(`No pinned cargo-zigbuild archive is declared for ${zigArch}.`);

const installRoot = await mkdtemp(join(process.env.RUNNER_TEMP || tmpdir(), "ytm-zig-"));
const archivePath = await downloadPinned(`Zig ${policy.zigVersion}`, archive, installRoot);
execFileSync("tar", ["-xJf", archivePath, "-C", installRoot], { stdio: "inherit" });
const zigDirectory = join(installRoot, `zig-${zigArch}-linux-${policy.zigVersion}`);
const toolEnvironment = {
  ...process.env,
  PATH: `${zigDirectory}${process.env.PATH ? `:${process.env.PATH}` : ""}`
};
execFileSync(join(zigDirectory, "zig"), ["version"], { env: toolEnvironment, stdio: "inherit" });

const zigbuild = await installCargoTool("cargo-zigbuild", zigbuildArchive, installRoot);
execFileSync(zigbuild, ["--version"], { env: toolEnvironment, stdio: "inherit" });

if (process.env.GITHUB_PATH) await appendFile(process.env.GITHUB_PATH, `${zigDirectory}\n`);
console.log(`installed Zig ${policy.zigVersion} and cargo-zigbuild ${policy.cargoZigbuildVersion} for ${zigArch}`);
