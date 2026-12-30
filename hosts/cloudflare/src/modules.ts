/**
 * `cloudflare:workers`, which is built into workerd and not on npm. `DurableObject` and `env` work.
 * Every other name workerd exports is a placeholder: it can be imported, and using it fails the trial.
 */

import { dirname } from "node:path";
import { isState } from "./state.ts";

type Env = Record<string, unknown>;

/** What an open trial gives the module. */
export interface ModuleHost {
  /** The `env` of the node whose code is running. */
  env(): Env;
  /** Fails the trial with the reason, and throws it. */
  unsupported(what: string): never;
}

let host: ModuleHost;

/** Makes the module read from this trial. A process has one copy of the module, and can have several trials open. */
export function serveModules(trial: ModuleHost): void {
  host = trial;
}

const unsupported = (name: string): never => host.unsupported(`${name} from cloudflare:workers`);

/** Stands for the object `target` returns, which can change. */
function proxy(target: () => object): Env {
  return new Proxy({}, {
    get: (_, key) => Reflect.get(target(), key),
    set: (_, key, value) => Reflect.set(target(), key, value),
    has: (_, key) => Reflect.has(target(), key),
    deleteProperty: (_, key) => Reflect.deleteProperty(target(), key),
    ownKeys: () => Reflect.ownKeys(target()),
    defineProperty: (_, key, d) => Reflect.defineProperty(target(), key, d),
    getOwnPropertyDescriptor: (_, key) => Reflect.getOwnPropertyDescriptor(target(), key),
  });
}

/** Keeps the `ctx` and `env` it's constructed with, and refuses the same arguments as workerd, in its words. */
class DurableObject {
  protected ctx: unknown;
  protected env: unknown;

  // Rest parameters, so its `length` is 0 as in workerd.
  constructor(...[ctx, env]: unknown[]) {
    const wrong = (n: number, type: string) => new TypeError(`Failed to construct 'DurableObjectBase': constructor parameter ${n} is not of type '${type}'.`);
    if (!isState(ctx)) throw wrong(1, "DurableObjectState");
    if ((typeof env !== "object" && typeof env !== "function") || env === null) throw wrong(2, "Object");
    this.ctx = ctx;
    this.env = env;
  }
}

/** A class that can be extended but not constructed, so an app can define classes the test never uses. */
const placeholderClass = (name: string) =>
  ({
    [name]: class {
      constructor() {
        unsupported(name);
      }
    },
  })[name]!;

const workers = {
  DurableObject,
  env: proxy(() => host.env()),
  WorkerEntrypoint: placeholderClass("WorkerEntrypoint"),
  WorkflowEntrypoint: placeholderClass("WorkflowEntrypoint"),
  RpcTarget: placeholderClass("RpcTarget"),
  RpcStub: placeholderClass("RpcStub"),
  RpcPromise: placeholderClass("RpcPromise"),
  RpcProperty: placeholderClass("RpcProperty"),
  ServiceStub: placeholderClass("ServiceStub"),
  waitUntil: () => unsupported("waitUntil"),
  withEnv: () => unsupported("withEnv"),
  withExports: () => unsupported("withExports"),
  withEnvAndExports: () => unsupported("withEnvAndExports"),
  abortIsolate: () => unsupported("abortIsolate"),
  exports: proxy(() => unsupported("exports")),
  cache: proxy(() => unsupported("cache")),
  tracing: proxy(() => unsupported("tracing")),
  // A method name, so using it does nothing by itself.
  restore: Symbol("cloudflare:workers:restore"),
};

const NAME = "cloudflare:workers";

/** Whether `cloudflare:workers` can be imported already: from a tsconfig path or Bun plugin of the project's, or an earlier trial. */
async function exists(main: string): Promise<boolean> {
  try {
    Bun.resolveSync(NAME, dirname(main));
    return true;
  } catch {
    return import(NAME).then(() => true, () => false);
  }
}

/** Makes `cloudflare:workers` importable in this process. */
export async function registerModules(main: string): Promise<void> {
  if (await exists(main)) return;
  Bun.plugin({
    name: "tear-cloudflare-workers",
    setup: (build) => void build.module(NAME, () => ({ exports: workers, loader: "object" })),
  });
}
