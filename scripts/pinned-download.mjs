import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

/** Downloads one archive into `directory` and refuses any bytes other than the pinned ones. */
export async function downloadPinned(name, { url, sha256 }, directory) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`Could not download ${name}: HTTP ${response.status}.`);
  const bytes = Buffer.from(await response.arrayBuffer());
  const digest = createHash("sha256").update(bytes).digest("hex");
  if (digest !== sha256) {
    throw new Error(`${name} archive checksum mismatch: expected ${sha256}, received ${digest}.`);
  }
  const path = join(directory, url.split("/").at(-1));
  await writeFile(path, bytes);
  return path;
}

/** Puts one released executable where `cargo install` would have put it. Needs GNU tar. */
export async function installCargoTool(name, archive, directory) {
  const path = await downloadPinned(name, archive, directory);
  const bin = join(process.env.CARGO_HOME || join(homedir(), ".cargo"), "bin");
  await mkdir(bin, { recursive: true });
  execFileSync("tar", ["-xf", path, "-C", bin, "--strip-components=1", "--wildcards", `*/${name}`], { stdio: "inherit" });
  return join(bin, name);
}
