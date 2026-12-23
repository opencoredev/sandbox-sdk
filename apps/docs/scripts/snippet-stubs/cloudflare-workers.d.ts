// The part of Cloudflare's runtime types that the Workers page uses. An app gets the real ones from `wrangler types`.
interface WorkerContext {
  waitUntil(promise: Promise<unknown>): void;
}

interface ExportedHandler<Env = unknown> {
  fetch?(request: Request, env: Env, ctx: WorkerContext): Response | Promise<Response>;
}

interface DurableObjectId {
  toString(): string;
}

interface DurableObjectNamespace<T> {
  idFromName(name: string): DurableObjectId;
  get(id: DurableObjectId): T;
}

declare module "cloudflare:workers" {
  export abstract class DurableObject<Env = unknown> {
    protected ctx: WorkerContext & {
      storage: {
        get<T>(key: string): Promise<T | undefined>;
        put<T>(key: string, value: T): Promise<void>;
        delete(key: string): Promise<boolean>;
      };
    };
    protected env: Env;
  }
}
