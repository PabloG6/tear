/**
 * `cloudflare:workers`: `DurableObject` and `env` as workerd has them, and the names tear doesn't
 * support yet, which can be imported and fail the trial once they're used. The outcomes marked
 * "as workerd" were recorded from workerd 1.20261216.1.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { builtins } from "@tear/host/builtins";
import { effect } from "@tear/host/effect";
import { type CloudflareOptions, cloudflare } from "../src/index.ts";
import { Rig } from "./helpers.ts";

const dirs: string[] = [];
const rigs: Rig[] = [];

afterEach(async () => {
  for (const rig of rigs.splice(0)) await rig.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const RUNTIMES = [["builtins()", () => builtins()], ["effect({ patchBuiltins: true })", () => effect({ patchBuiltins: true })]] as const;

const CONFIG = {
  main: "worker.js",
  vars: { GREETING: "hello", LIMITS: { seats: 2 } },
  durable_objects: { bindings: [{ name: "ROOM", class_name: "Room" }] },
  kv_namespaces: [{ binding: "KV", id: "kv" }],
};

/** A host for a Worker with this source, on a wrangler config of `CONFIG` and `more`. */
function rigFor(source: string, more: object = {}, runtime: CloudflareOptions["runtime"] = effect({ patchBuiltins: true })): Rig {
  const dir = mkdtempSync(join(tmpdir(), "tear-cf-workers-module-"));
  dirs.push(dir);
  writeFileSync(join(dir, "wrangler.json"), JSON.stringify({ ...CONFIG, ...more }));
  writeFileSync(join(dir, "worker.js"), source);
  const rig = new Rig(cloudflare({ wrangler: join(dir, "wrangler.json"), runtime, env: ({ urls }) => ({ PAYMENTS_URL: urls["payments"] }) }));
  rigs.push(rig);
  return rig;
}

async function get(rig: Rig, path: string): Promise<string> {
  const c = rig.send(path, "GET");
  for (const r of await rig.run()) if (!r.ok) throw new Error(r.error.message);
  return rig.response(c)!.text;
}

/** `/<object>/<method>` calls that method of a `Room`; `/<name>` calls `routes[name]`. */
const worker = (room: string, routes = "") => `
import { DurableObject, env } from "cloudflare:workers";
const top = { greeting: env.GREETING, kv: env.KV, api: env.API, rooms: env.ROOM, jobs: env.JOBS };
export class Room extends DurableObject {
  ${room}
}
const routes = { ${routes} };
export default {
  async fetch(request, handlerEnv) {
    const [, name, method] = new URL(request.url).pathname.split("/");
    const out = method === undefined ? await routes[name](handlerEnv) : await handlerEnv.ROOM.getByName(name)[method]();
    return new Response(typeof out === "string" ? out : JSON.stringify(out));
  },
};`;

describe("DurableObject", () => {
  for (const [name, runtime] of RUNTIMES) {
    test(`gives a class its ctx and env, on ${name}`, async () => {
      const rig = rigFor(
        worker(`
          async join() {
            const n = ((await this.ctx.storage.get("n")) ?? 0) + 1;
            await this.ctx.storage.put("n", n);
            return [this.env.GREETING, this.ctx.id.name, n];
          }`),
        {},
        runtime(),
      );
      await rig.open();
      expect(await get(rig, "/lobby/join")).toBe('["hello","lobby",1]');
      await rig.evict("do:Room/lobby");
      expect(await get(rig, "/lobby/join")).toBe('["hello","lobby",2]');
      expect(await get(rig, "/attic/join")).toBe('["hello","attic",1]');
    });
  }

  test("a constructor of the class's own runs around super(ctx, env)", async () => {
    const rig = rigFor(
      worker(`
        greeting = this.env.GREETING;
        constructor(ctx, env) {
          super(ctx, { ...env, GREETING: "own" });
          ctx.blockConcurrencyWhile(async () => { this.ready = await ctx.storage.get("n") ?? "empty"; });
        }
        read() { return [this.greeting, this.env.GREETING, this.ready, this.ctx.id.name]; }`),
    );
    await rig.open();
    expect(await get(rig, "/lobby/read")).toBe('["own","own","empty","lobby"]');
  });

  // As workerd, in its words. tear reports a constructor that throws as a failed trial.
  for (const [args, message] of [
    ["", "constructor parameter 1 is not of type 'DurableObjectState'"],
    ["null, env", "constructor parameter 1 is not of type 'DurableObjectState'"],
    ["{ storage: ctx.storage }, env", "constructor parameter 1 is not of type 'DurableObjectState'"],
    ["ctx", "constructor parameter 2 is not of type 'Object'"],
    ["ctx, null", "constructor parameter 2 is not of type 'Object'"],
  ] as const) {
    test(`refuses super(${args})`, async () => {
      const rig = rigFor(worker(`constructor(ctx, env) { super(${args}); } hi() { return "hi"; }`));
      await rig.open();
      await expect(get(rig, "/lobby/hi")).rejects.toThrow(`Failed to construct 'DurableObjectBase': ${message}`);
    });
  }

  test("accepts a ctx made from the object's own, and a function as env, as workerd", async () => {
    const rig = rigFor(
      worker(`
        constructor(ctx, env) { super(Object.create(ctx), () => {}); }
        read() { return [this.ctx.id.name, typeof this.env]; }`),
    );
    await rig.open();
    expect(await get(rig, "/lobby/read")).toBe('["lobby","function"]');
  });
});

describe("env", () => {
  test("is there at the top of the file, in the handler and in an object", async () => {
    const rig = rigFor(
      worker(
        `read() { return [top.greeting, env.GREETING, env.PAYMENTS_URL, typeof env.ROOM.getByName, env === this.env]; }`,
        `read: (handlerEnv) => [top.greeting, env.GREETING, env.PAYMENTS_URL, typeof env.ROOM.getByName, env === handlerEnv],
         keys: (handlerEnv) => [Object.keys(env).join() === Object.keys(handlerEnv).join(), "KV" in env, "NOPE" in env, typeof env.NOPE, JSON.stringify({ ...env }.LIMITS)]`,
      ),
    );
    await rig.open();
    const read = '["hello","hello","http://payments.tear.test","function",false]';
    expect(await get(rig, "/read")).toBe(read);
    expect(await get(rig, "/lobby/read")).toBe(read);
    expect(await get(rig, "/keys")).toBe('[true,true,false,"undefined","{\\"seats\\":2}"]');
  });

  test("is the handler's env: a change in either is seen in both, and by later requests", async () => {
    const rig = rigFor(
      worker(
        "",
        `write: (handlerEnv) => { env.GREETING = "imported"; handlerEnv.ADDED = "handler"; delete env.PAYMENTS_URL; return [handlerEnv.GREETING, env.ADDED, "PAYMENTS_URL" in handlerEnv]; },
         read: (handlerEnv) => [env.GREETING, handlerEnv.GREETING, env.ADDED, "PAYMENTS_URL" in env],
         define: (handlerEnv) => { Object.defineProperty(env, "FIXED", { value: 1, configurable: true }); return [handlerEnv.FIXED, Object.keys(env).includes("FIXED"), Object.getOwnPropertyDescriptor(env, "FIXED")]; }`,
      ),
    );
    await rig.open();
    expect(await get(rig, "/write")).toBe('["imported","handler",false]');
    expect(await get(rig, "/read")).toBe('["imported","imported","handler",false]');
    expect(await get(rig, "/define")).toBe('[1,false,{"value":1,"writable":false,"enumerable":false,"configurable":true}]');
  });

  test("can still be changed after Object.preventExtensions or a failed Object.freeze, as workerd", async () => {
    const rig = rigFor(
      worker(
        "",
        `prevent: (handlerEnv) => { Object.preventExtensions(env); env.ADDED = 1; return [handlerEnv.ADDED, env.ADDED]; },
         freeze: (handlerEnv) => { let threw = false; try { Object.freeze(env); } catch { threw = true; } env.GREETING = "changed"; return [threw, handlerEnv.GREETING, env.GREETING]; }`,
      ),
    );
    await rig.open();
    expect(await get(rig, "/prevent")).toBe("[1,1]");
    expect(await get(rig, "/freeze")).toBe('[true,"changed","changed"]');
  });

  test("lasts as long as the isolate: objects of a class share it, eviction keeps it, a reset doesn't", async () => {
    const rig = rigFor(
      worker(
        `write() { env.GREETING = "changed"; this.env.LIMITS.seats = 9; return "ok"; }
         read() { return [env.GREETING, this.env.GREETING, env.LIMITS.seats]; }`,
        `write: () => { env.GREETING = "worker's"; return "ok"; }, read: () => env.GREETING`,
      ),
    );
    await rig.open();
    await get(rig, "/a/write");
    expect(await get(rig, "/b/read")).toBe('["changed","changed",9]');
    await rig.evict("do:Room/a");
    await rig.evict("do:Room/b");
    expect(await get(rig, "/b/read")).toBe('["changed","changed",9]');
    // The Worker has an isolate of its own.
    expect(await get(rig, "/read")).toBe("hello");
    await get(rig, "/write");
    await rig.evict("worker");
    expect(await get(rig, "/read")).toBe("worker's");
    for (const isolate of ["Room", "worker"]) await rig.act("worker", { kind: "reset-isolate", isolate });
    expect(await get(rig, "/b/read")).toBe('["hello","hello",2]');
    expect(await get(rig, "/read")).toBe("hello");
  });

  test("makes a new id at the top of the file after a restart, not the one from before", async () => {
    const rig = rigFor(`const id = env.ROOM.newUniqueId().toString(); ${worker("", "id: () => id, later: () => env.ROOM.newUniqueId().toString()")}`);
    const dataDir = mkdtempSync(join(tmpdir(), "tear-cf-workers-module-data-"));
    dirs.push(dataDir);
    await rig.open(1n, dataDir);
    const ids = [await get(rig, "/id"), await get(rig, "/later")];
    await rig.close();
    await rig.open(1n, dataDir, true);
    ids.push(await get(rig, "/id"), await get(rig, "/later"));
    expect(new Set(ids).size).toBe(4);
  });

  test("starts from the config again in the next trial", async () => {
    const rig = rigFor(worker("", `write: () => { env.GREETING = "changed"; env.LIMITS.seats = 9; return "ok"; }, read: () => [env.GREETING, env.LIMITS.seats]`));
    await rig.open();
    await get(rig, "/write");
    await rig.close();
    await rig.open();
    expect(await get(rig, "/read")).toBe('["hello",2]');
  });

  for (const [name, runtime] of RUNTIMES) {
    test(`is each Worker's own when two are open in one process, on ${name}`, async () => {
      const source = worker("read() { return [top.greeting, env.GREETING]; }", "read: () => [top.greeting, env.GREETING]");
      const [one, two] = ["one", "two"].map((GREETING) => rigFor(source, { vars: { GREETING } }, runtime())) as [Rig, Rig];
      await one.open();
      await two.open();
      for (const path of ["/read", "/lobby/read"]) {
        expect(await get(one, path)).toBe('["one","one"]');
        expect(await get(two, path)).toBe('["two","two"]');
      }
      await two.close();
      expect(await get(one, "/read")).toBe('["one","one"]');
      expect(await get(one, "/attic/read")).toBe('["one","one"]');
    });

    test(`works for the object that's running in a promise made at the top of the file, on ${name}`, async () => {
      const rig = rigFor(
        `const resolve = {}, sent = {};
        ${worker("async ready() { const { name } = this.ctx.id; resolve[name](); await sent[name]; return name; }")}
        for (const name of ["a", "b"]) sent[name] = new Promise((ok) => { resolve[name] = ok; }).then(() => env.JOBS.send(name));`,
        { queues: { producers: [{ binding: "JOBS", queue: "jobs" }], consumers: [{ queue: "jobs" }] } },
        runtime(),
      );
      await rig.open();
      for (const name of ["a", "b"]) rig.send(`/${name}/ready`, "GET");
      const out = (await rig.run()).flatMap((r) => r.out);
      expect(out.filter((m) => m.kind === "enqueue").map((m) => m.from)).toEqual(["do:Room/a", "do:Room/b"]);
    });

    test(`a binding read at the top of the file works for each object while another is held or restarted, on ${name}`, async () => {
      const rig = rigFor(
        worker(`
          hold() { return this.ctx.blockConcurrencyWhile(async () => { await top.kv.put("held", "yes"); return (await fetch(env.PAYMENTS_URL)).text(); }); }
          async use() { await top.kv.put(this.ctx.id.name, "used"); return top.kv.get(this.ctx.id.name); }
          call() { return top.rooms.getByName("c").use(); }
          async pay() { return (await top.api.fetch("http://api/charge")).text(); }
          async send() { await top.jobs.send("job"); return "sent"; }`),
        { services: [{ binding: "API", service: "payments" }], queues: { producers: [{ binding: "JOBS", queue: "jobs" }], consumers: [{ queue: "jobs" }] } },
        runtime(),
      );
      await rig.open();
      const held = rig.send("/a/hold", "GET");
      await rig.run();
      expect(rig.payments.length).toBe(1);
      const waiting = rig.send("/a/use", "GET");
      expect(await get(rig, "/b/use")).toBe("used");
      expect(await get(rig, "/b/call")).toBe("used");
      const paid = rig.send("/b/pay", "GET");
      await rig.run();
      expect(rig.payments.map((m) => m.from)).toEqual(["do:Room/a", "do:Room/b"]);
      for (const m of [...rig.payments]) rig.pay(m);
      await rig.run();
      expect(rig.response(paid)!.text).toBe("ok");
      expect(rig.response(held)!.text).toBe("ok");
      expect(rig.response(waiting)!.text).toBe("used");
      const sent = rig.send("/b/send", "GET");
      const out = [...(await rig.next()).out, ...(await rig.next()).out];
      expect(out.filter((m) => m.kind === "enqueue").map((m) => m.from)).toEqual(["do:Room/b"]);
      rig.queue = rig.queue.filter((m) => m.kind !== "enqueue");
      await rig.run();
      expect(rig.response(sent)!.text).toBe("sent");
      // The first object to run is the one the binding was made for.
      await rig.evict("do:Room/a");
      expect(await get(rig, "/b/call")).toBe("used");
      expect(await get(rig, "/a/call")).toBe("used");
    });

    test(`a KV binding read at the top of the file knows which object wrote and which reads, on ${name}`, async () => {
      const rig = rigFor(
        worker(`
          async put() { await top.kv.put("k", this.ctx.id.name); return "ok"; }
          get() { return top.kv.get("k"); }`),
        {},
        runtime(),
      );
      await rig.open();
      /** How many times a read of the key could have given an older value: once for another object's write. */
      const choices = async (path: string) => {
        rig.send(path, "GET");
        const replies = await rig.run();
        return replies.flatMap((r) => r.decisions.platform.decisions).length;
      };
      expect(await choices("/a/put")).toBe(0);
      expect(await choices("/a/get")).toBe(0);
      expect(await choices("/b/get")).toBe(1);
      expect(await choices("/b/put")).toBe(0);
      expect(await choices("/b/get")).toBe(0);
      expect(await choices("/a/get")).toBe(1);
    });
  }
});

describe("calls at the top of the file", () => {
  const more = {
    services: [{ binding: "API", service: "payments" }],
    queues: { producers: [{ binding: "JOBS", queue: "jobs" }] },
    d1_databases: [{ binding: "DB", database_name: "db", database_id: "db" }],
  };

  // As workerd, which refuses to start the Worker.
  for (const call of [
    'env.KV.get("k")',
    'env.KV.put("k", "v")',
    'env.DB.prepare("select 1").all()',
    'env.JOBS.send("job")',
    'env.API.fetch("http://api/")',
    'env.ROOM.getByName("a")',
    'fetch("http://payments.tear.test/")',
  ]) {
    test(`await ${call} fails the trial`, async () => {
      const rig = rigFor(`import { env } from "cloudflare:workers"; await ${call}; export class Room {} export default { fetch: () => new Response("ran") };`, more);
      await expect(rig.open()).rejects.toThrow("Disallowed operation called within global scope.");
      expect(rig.payments).toEqual([]);
    });
  }

  // As workerd, which drops the call.
  for (const [name, runtime] of RUNTIMES) {
    test(`do nothing if the Worker doesn't wait for them, on ${name}`, async () => {
      const calls = ['KV.put("k", "v")', 'KV.delete("k")', "KV.list()", 'DB.prepare("select 1").all()', 'DB.exec("select 1")', 'DB.batch([env.DB.prepare("select 1")])', 'JOBS.send("job")', 'JOBS.sendBatch([{ body: "job" }])', 'API.fetch("http://api/")'];
      const rig = rigFor(
        `import { DurableObject, env } from "cloudflare:workers";
        ${calls.map((c) => `env.${c};`).join("\n")}
        export class Room extends DurableObject { read() { return this.env.KV.get("k"); } }
        export default { fetch: async (_, handlerEnv) => new Response(JSON.stringify([await handlerEnv.KV.get("k"), await handlerEnv.ROOM.getByName("a").read()])) };`,
        more,
        runtime(),
      );
      await rig.open();
      expect(await get(rig, "/")).toBe("[null,null]");
      expect(rig.payments).toEqual([]);
    });
  }

  test("do nothing in a function of the Worker's that it doesn't wait for, also for calls that throw at once", () => {
    for (const call of ['KV.get("k")', 'KV.put("k", "v")', 'ROOM.getByName("a")']) {
      const config = JSON.stringify({ ...CONFIG, main: "worker.js" });
      expect(
        answer({
          "wrangler.json": config,
          "worker.js": `import { env } from "cloudflare:workers"; async function warm() { await env.${call}; } warm(); export class Room {} export default { fetch: () => new Response("ran") };`,
        }),
      ).toBe("ran");
    }
  });

  test("KV's reads throw at once, so not waiting for one doesn't help", async () => {
    for (const read of ["get", "getWithMetadata"]) {
      const rig = rigFor(`import { env } from "cloudflare:workers"; env.KV.${read}("k"); export class Room {} export default { fetch: () => new Response("ran") };`, more);
      await expect(rig.open()).rejects.toThrow("Disallowed operation called within global scope.");
    }
  });

  test("are refused in a class's isolate too; what only reads env is allowed", async () => {
    const rig = rigFor(
      `import { DurableObject, env } from "cloudflare:workers";
      const id = env.ROOM.idFromName("a"), query = env.DB.prepare("select 1 as one");
      let refused = "";
      try { await env.KV.get("k"); } catch (err) { refused = err.message.slice(0, 20); }
      export class Room extends DurableObject { async read() { return [refused, id.name, await env.KV.get("k"), await query.first("one")]; } }
      export default { fetch: async () => new Response(JSON.stringify(await env.ROOM.get(id).read())) };`,
      more,
    );
    await rig.open();
    expect(await get(rig, "/")).toBe('["Disallowed operation","a",null,1]');
  });
});

/** What a Worker answers in a new process, since a process registers the module once, and `bun test` counts every unhandled rejection. */
function answer(files: Record<string, string>, first = ""): string {
  const dir = mkdtempSync(join(tmpdir(), "tear-cf-own-module-"));
  dirs.push(dir);
  const all = {
    "worker.js": 'import * as workers from "cloudflare:workers"; export default { fetch: () => new Response(workers.marker ?? "tear") };',
    "run.ts": `${first}
      const { cloudflare } = await import(${JSON.stringify(import.meta.resolve("../src/index.ts"))});
      const { Rig } = await import(${JSON.stringify(import.meta.resolve("./helpers.ts"))});
      const rig = new Rig(cloudflare(${JSON.stringify("wrangler.json" in files ? { wrangler: join(dir, "wrangler.json") } : { main: join(dir, "worker.js") })}));
      await rig.open();
      const c = rig.send("/", "GET");
      await rig.run();
      console.log(rig.response(c).text);
      await rig.close();`,
    ...files,
  };
  for (const [name, text] of Object.entries(all)) writeFileSync(join(dir, name), text);
  const p = Bun.spawnSync([process.execPath, join(dir, "run.ts")], { stdout: "pipe", stderr: "pipe" });
  return p.stdout.toString().trim() || p.stderr.toString();
}

describe("a project with a cloudflare:workers of its own", () => {
  test("keeps it, whether it's a tsconfig path or a Bun plugin", () => {
    expect(answer({})).toBe("tear");
    const tsconfig = JSON.stringify({ compilerOptions: { paths: { "cloudflare:workers": ["./own.js"] } } });
    expect(answer({ "own.js": 'export const marker = "own path";', "tsconfig.json": tsconfig })).toBe("own path");
    const plugin = 'Bun.plugin({ name: "own", setup: (b) => void b.module("cloudflare:workers", () => ({ exports: { marker: "own plugin" }, loader: "object" })) });';
    expect(answer({}, plugin)).toBe("own plugin");
  });
});

describe("what isn't supported yet", () => {
  /** Runs `use` in the Worker, which catches what it throws; the trial fails all the same. */
  async function failure(use: string, more: object = {}): Promise<string> {
    const rig = rigFor(
      `import * as workers from "cloudflare:workers";
      export class Room extends workers.DurableObject {}
      export default { async fetch(request, env) { try { await (${use}); } catch {} return new Response("caught"); } };`,
      more,
    );
    await rig.open();
    return get(rig, "/").catch((err: Error) => err.message);
  }

  const classes = ["WorkerEntrypoint", "WorkflowEntrypoint", "RpcTarget", "RpcStub", "RpcPromise", "RpcProperty", "ServiceStub"];
  const functions = ["waitUntil", "withEnv", "withExports", "withEnvAndExports", "abortIsolate"];
  const objects = ["exports", "cache", "tracing"];

  test("every name workerd exports can be imported, and its classes extended", async () => {
    const rig = rigFor(
      `import * as workers from "cloudflare:workers";
      ${classes.map((name) => `class My${name} extends workers.${name} {}`).join("\n")}
      export class Room extends workers.DurableObject {}
      export default { fetch: () => new Response(Object.keys(workers).sort().join() + workers.DurableObject.length + String(workers.restore) + workers.RpcTarget.name) };`,
    );
    await rig.open();
    expect(await get(rig, "/")).toBe([...classes, ...functions, ...objects, "DurableObject", "env", "restore"].sort().join() + "0Symbol(cloudflare:workers:restore)RpcTarget");
  });

  for (const [name, use] of [
    ...classes.map((name) => [name, `new (class extends workers.${name} {})({}, env)`]),
    ...functions.map((name) => [name, `workers.${name}()`]),
    ...objects.map((name) => [name, `workers.${name}.anything`]),
  ] as [string, string][]) {
    test(`using ${name} fails the trial, even when the app catches the error`, async () => {
      expect(await failure(use)).toContain(`tear doesn't support ${name} from cloudflare:workers yet`);
    });
  }

  test("an object using one fails the trial too", async () => {
    const rig = rigFor(
      `import { DurableObject, waitUntil } from "cloudflare:workers";
      export class Room extends DurableObject { hi() { try { waitUntil(Promise.resolve()); } catch {} return "hi"; } }
      export default { fetch: async (request, env) => new Response(await env.ROOM.getByName("a").hi()) };`,
    );
    await rig.open();
    await expect(get(rig, "/")).rejects.toThrow("tear doesn't support waitUntil from cloudflare:workers yet");
  });

  test("a function as the default export isn't called a class", async () => {
    for (const main of ["function handler() {}", "() => {}"]) {
      const rig = rigFor(`export class Room {} export default ${main};`);
      await rig.open();
      await expect(get(rig, "/")).rejects.toThrow("has no default export with fetch");
    }
  });

  test("a class as the default export", async () => {
    const source = `import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";
      export class Room extends DurableObject {}
      export default class extends WorkerEntrypoint { fetch() { return new Response("hi"); } }`;
    const rig = rigFor(source, { queues: { consumers: [{ queue: "jobs" }] } });
    await rig.open();
    await expect(get(rig, "/")).rejects.toThrow(/tear doesn't support a class as the default export of .*worker\.js yet/);
    const scheduled = await rig.act("worker", { kind: "scheduled" });
    expect(scheduled.ok ? "" : scheduled.error.message).toContain("tear doesn't support a class as the default export");
    rig.sendFrom({ conn: "worker/q1", from: "worker", to: "worker", kind: "enqueue", queue: "jobs", body: { text: '{"messages":[]}' } });
    const [queued] = await rig.run();
    expect(queued!.ok ? "" : queued!.error.message).toContain("tear doesn't support a class as the default export");
  });
});
