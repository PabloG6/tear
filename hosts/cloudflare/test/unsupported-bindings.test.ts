/**
 * Workflow bindings and a service binding's methods: using one fails the trial with the reason, and
 * looking at one doesn't. "As workerd" was recorded from workerd 1.20261216.1.
 */
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type CloudflareOptions, cloudflare } from "../src/index.ts";
import { Rig } from "./helpers.ts";

const dirs: string[] = [];
const rigs: Rig[] = [];

afterEach(async () => {
  for (const rig of rigs.splice(0)) await rig.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A Worker that answers with `use`, or "caught" when that throws. `/object` runs it in a Durable Object. */
async function open(use: string, options: CloudflareOptions = {}): Promise<Rig> {
  const dir = mkdtempSync(join(tmpdir(), "tear-cf-unsupported-"));
  dirs.push(dir);
  writeFileSync(
    join(dir, "worker.js"),
    `async function run(env) {
      try { return new Response(String(await (async () => (${use}))())); } catch { return new Response("caught"); }
    }
    export class Room { constructor(state, env) { this.env = env; } fetch() { return run(this.env); } }
    export default { fetch: (request, env) => new URL(request.url).pathname === "/object" ? env.ROOM.getByName("a").fetch(request) : run(env) };`,
  );
  const config = {
    main: "worker.js",
    durable_objects: { bindings: [{ name: "ROOM", class_name: "Room" }] },
    services: [
      { binding: "API", service: "payments", entrypoint: "Api" },
      { binding: "PAYMENTS", service: "payments" },
    ],
    // In another Worker: tear can't load one that imports `WorkflowEntrypoint` yet.
    workflows: [{ binding: "SIGNUP", name: "signup", class_name: "Signup", script_name: "workflows" }],
  };
  writeFileSync(join(dir, "wrangler.json"), JSON.stringify(config));
  const rig = new Rig(cloudflare({ wrangler: join(dir, "wrangler.json"), ...options }));
  rigs.push(rig);
  await rig.open();
  return rig;
}

/** The Worker's answer, or why the trial failed. */
async function answer(rig: Rig, path: string): Promise<string> {
  const conn = rig.send(path, "GET");
  const failed = (await rig.run()).find((reply) => !reply.ok);
  return failed !== undefined && !failed.ok ? failed.error.message : rig.response(conn)!.text;
}

const service = (use: string) => `tear doesn't support a service binding's methods (${use}) yet`;
const workflows = (use: string) => `tear doesn't support Workflows (${use}) yet`;

for (const [use, message] of [
  ['env.SIGNUP.create({ id: "ann" })', workflows("env.SIGNUP.create()")],
  ['env.SIGNUP.get("ann")', workflows("env.SIGNUP.get()")],
  ['env.API.getUser("ann")', service("env.API.getUser()")],
  ['env.PAYMENTS.getUser("ann")', service("env.PAYMENTS.getUser()")],
  ['env.API.users.get("ann")', service("env.API.users.get()")],
  ["env.API.name", service("env.API.name")],
] as const) {
  test.each(["/", "/object"])(`${use} fails the trial, even though the app catches the error (%s)`, async (path) => {
    expect(await answer(await open(use), path)).toContain(message);
  });
}

test.each([
  ["typeof env.SIGNUP.create", "function"],
  ["typeof env.API.getUser", "function"],
  ["typeof (await env.SIGNUP)", "object"],
  ["typeof (await env.API)", "object"],
  ["typeof JSON.stringify(env.API)", "string"],
  ["typeof String(env.API)", "string"],
])("only looking at a binding works, as workerd: %s", async (use, expected) => {
  expect(await answer(await open(use), "/")).toBe(expected);
});

test("a service binding with an entrypoint still sends its fetch to the service", async () => {
  const rig = await open('(await env.API.fetch("http://api/charge")).text()');
  const conn = rig.send("/", "GET");
  await rig.run();
  expect(rig.payments).toMatchObject([{ kind: "request", url: "http://api/charge" }]);
  rig.pay(rig.payments[0]!, 200, "paid");
  await rig.run();
  expect(rig.response(conn)!.text).toBe("paid");
});

test.each(["/", "/object"])("the env option can give a fake Workflow and a fake service binding (%s)", async (path) => {
  const fakes = { SIGNUP: { create: () => "started" }, API: { getUser: (name: string) => `user ${name}` } };
  const rig = await open('[env.SIGNUP.create(), env.API.getUser("ann")]', { env: () => fakes });
  expect(await answer(rig, path)).toBe("started,user ann");
});
