/**
 * A system file that pairs a `cloudflare()` host with a `js({ engine: "node" })` one is imported by
 * the Node host's process too: `@tear/cloudflare` loads on Node (`bun:sqlite` only once a store
 * opens, which only the Bun host does).
 */
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const NODE = process.env["TEAR_NODE"] || "node";
const LOADER = pathToFileURL(join(import.meta.dir, "..", "..", "typescript", "src", "system", "node-loader.mjs")).href;
const INDEX = pathToFileURL(join(import.meta.dir, "..", "src", "index.ts")).href;

test("@tear/cloudflare imports on Node without bun:sqlite", () => {
  const script = `const m = await import(${JSON.stringify(INDEX)}); console.log(typeof m.cloudflare, typeof m.DoStore, typeof Bun);`;
  const r = Bun.spawnSync([NODE, "--no-warnings=ExperimentalWarning", "--import", LOADER, "--input-type=module", "-e", script], { stdout: "pipe", stderr: "pipe" });
  expect(r.stderr.toString()).toBe("");
  expect(r.stdout.toString().trim()).toBe("function function undefined");
  expect(r.exitCode).toBe(0);
});

test("every kind of wrangler config loads on Node", () => {
  const dir = mkdtempSync(join(tmpdir(), "tear-node-wrangler-"));
  try {
    writeFileSync(join(dir, "wrangler.toml"), 'main = "worker.ts"\n[[durable_objects.bindings]]\nname = "BOX"\nclass_name = "Box"\n');
    const json = '"main": "worker.ts", "durable_objects": { "bindings": [{ "name": "BOX", "class_name": "Box" }] }';
    writeFileSync(join(dir, "wrangler.json"), `{ ${json} }`);
    writeFileSync(join(dir, "wrangler.jsonc"), `\uFEFF{ // a comment\n ${json}, /* a trailing comma */ }`);
    const script = `
      const { cloudflare, loadWrangler } = await import(${JSON.stringify(INDEX)});
      for (const name of ["wrangler.toml", "wrangler.json", "wrangler.jsonc"]) {
        const wrangler = ${JSON.stringify(dir)} + "/" + name;
        console.log(name, loadWrangler(wrangler).durableObjects[0].className, cloudflare({ wrangler }).dynamic.join());
      }`;
    const r = Bun.spawnSync([NODE, "--no-warnings=ExperimentalWarning", "--import", LOADER, "--input-type=module", "-e", script], { stdout: "pipe", stderr: "pipe" });
    expect(r.stderr.toString()).toBe("");
    expect(r.stdout.toString().trim().split("\n")).toEqual(["wrangler.toml Box do:Box/*", "wrangler.json Box do:Box/*", "wrangler.jsonc Box do:Box/*"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
