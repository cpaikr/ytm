import { execFileSync } from "node:child_process";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installCargoTool } from "./pinned-download.mjs";

if (process.platform !== "linux" || process.arch !== "x64") {
  throw new Error("The pinned validation tools are Linux x64 builds. See README.md for the cargo install commands.");
}

const tools = JSON.parse(await readFile(new URL("validation-tools.json", import.meta.url), "utf8"));
const downloads = await mkdtemp(join(process.env.RUNNER_TEMP || tmpdir(), "ytm-validation-tools-"));
for (const { name, version, ...archive } of tools) {
  const executable = await installCargoTool(name, archive, downloads);
  // Cargo runs a subcommand's executable with the subcommand's name first.
  const reported = execFileSync(executable, [name.replace("cargo-", ""), "--version"], { encoding: "utf8" }).trim();
  if (reported.split(" ").at(-1) !== version) throw new Error(`Expected ${name} ${version}, received ${reported}.`);
  console.log(`installed ${name} ${version}`);
}
