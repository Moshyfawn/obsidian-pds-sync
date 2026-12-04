import {
  Client,
  type FetchHandlerObject,
  parseRateLimitHeaders,
  retryFetchHandler,
} from "@atcute/client";
import {
  CompositeDidDocumentResolver,
  CompositeHandleResolver,
  DohJsonHandleResolver,
  LocalActorResolver,
  PlcDidDocumentResolver,
  WebDidDocumentResolver,
  WellKnownHandleResolver,
} from "@atcute/identity-resolver";
import type { ActorIdentifier, Did } from "@atcute/lexicons";
import {
  AuthorizationError,
  configureOAuth,
  createAuthorizationUrl,
  deleteStoredSession,
  finalizeAuthorization,
  getSession,
  OAuthUserAgent,
  TokenRefreshError,
} from "@atcute/oauth-browser-client";
import { CLIENT_ID, REDIRECT_URI } from "./scopes";

export type SpaceRef = `at:space/${string}`;

export type SessionState = "signedOut" | "signedIn" | "expired";

export type SignInOutcome = { status: "cancelled" } | { status: "signedIn"; did: string };

export interface WriteResult {
  uri: string;
  cid: string;
  rev?: string;
}

export interface ListedRecord {
  uri: string;
  collection: string;
  rkey: string;
  cid: string;
  value: Record<string, unknown>;
}

export interface BlobRef {
  $type: "blob";
  ref: { $link: string };
  mimeType: string;
  size: number;
}

export interface SpaceView {
  space: SpaceRef;
  repoRev?: string;
  spaceRev?: string;
}

export interface RepoOp {
  rev: string;
  collection: string;
  rkey: string;
  cid: string | null;
  prev: string | null;
  value?: Record<string, unknown>;
}

export class XrpcError extends Error {
  constructor(
    readonly code: string | undefined,
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "XrpcError";
  }
}

export class SessionExpiredError extends Error {
  constructor() {
    super("Signed out. Sign in again to keep syncing.");
    this.name = "SessionExpiredError";
  }
}

type Swap =
  | { space?: undefined; swapRecord?: string | null }
  | { space: SpaceRef; swapRecord?: undefined };

type Listing = { limit?: number; cursor?: string } & (
  | { space?: undefined; collection: string }
  | { space: SpaceRef; collection?: string }
);

type Raw = Client<Record<string, unknown>, Record<string, unknown>>;

type RawResponse =
  | { ok: true; status: number; data: unknown }
  | { ok: false; status: number; data: { error?: string; message?: string } };

interface RawWrite {
  uri: string;
  cid: string;
  commit?: { rev: string };
}

const DOH_URL = "https://cloudflare-dns.com/dns-query";

export class AtpClient {
  private agent: OAuthUserAgent | null = null;
  private rpc: Raw | null = null;
  #did: string | null = null;
  #handle: string | null = null;
  #state: SessionState = "signedOut";
  private readonly listeners = new Set<(state: SessionState) => void>();
  #rateLimitedUntil: Date | null = null;
  private readonly rateLimitListeners = new Set<(until: Date | null) => void>();

  constructor(storageName: string | null) {
    if (storageName === null) return;
    configureOAuth({
      storageName,
      metadata: { client_id: CLIENT_ID, redirect_uri: REDIRECT_URI },
      identityResolver: new LocalActorResolver({
        handleResolver: new CompositeHandleResolver({
          strategy: "race",
          methods: {
            dns: new DohJsonHandleResolver({ dohUrl: DOH_URL }),
            http: new WellKnownHandleResolver(),
          },
        }),
        didDocumentResolver: new CompositeDidDocumentResolver({
          methods: {
            plc: new PlcDidDocumentResolver(),
            web: new WebDidDocumentResolver(),
          },
        }),
      }),
    });
  }

  get did(): string | null {
    return this.#did;
  }

  get handle(): string | null {
    return this.#handle;
  }

  get state(): SessionState {
    return this.#state;
  }

  get isLoggedIn(): boolean {
    return this.#state === "signedIn";
  }

  get pdsUrl(): string | null {
    return this.agent?.session.info.aud ?? null;
  }

  get accountUrl(): string | null {
    const issuer = this.agent?.session.info.server.issuer;
    return issuer ? new URL("/account", issuer).toString() : null;
  }

  get grantedScope(): string {
    return this.agent?.session.token.scope ?? "";
  }

  onStateChange(listener: (state: SessionState) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  get rateLimitedUntil(): Date | null {
    return this.#rateLimitedUntil;
  }

  onRateLimit(listener: (until: Date | null) => void): () => void {
    this.rateLimitListeners.add(listener);
    return () => this.rateLimitListeners.delete(listener);
  }

  async resume(did: string): Promise<void> {
    let agent: OAuthUserAgent;
    try {
      agent = new OAuthUserAgent(await getSession(did as Did, { allowStale: true }));
    } catch (err) {
      if (!(err instanceof TokenRefreshError)) throw err;
      this.#did = did;
      this.setState("expired");
      return;
    }
    if (agent.sub !== did) {
      console.warn("[pds-sync] stored session is for", agent.sub, "not", did);
      throw new Error("Sign in again.");
    }
    this.attach(agent);
    try {
      await agent.getSession();
    } catch (err) {
      if (err instanceof TokenRefreshError) {
        this.expire(agent);
        return;
      }
    }
    await this.ensureHandle();
  }

  async authorize(identifier: string, scope: string): Promise<URL> {
    return createAuthorizationUrl({
      target: { type: "account", identifier: identifier as ActorIdentifier },
      scope,
    });
  }

  async finishAuthorization(params: URLSearchParams): Promise<SignInOutcome> {
    let agent: OAuthUserAgent;
    try {
      agent = new OAuthUserAgent((await finalizeAuthorization(params)).session);
    } catch (err) {
      if (err instanceof AuthorizationError && err.error === "access_denied") {
        return { status: "cancelled" };
      }
      throw err;
    }
    this.attach(agent);
    await this.ensureHandle();
    return { status: "signedIn", did: agent.sub };
  }

  async signOut(): Promise<void> {
    const { agent } = this;
    const did = this.#did;
    this.agent = null;
    this.rpc = null;
    this.#did = null;
    this.#handle = null;
    this.setState("signedOut");
    try {
      if (agent) await agent.signOut();
      else if (did) deleteStoredSession(did as Did);
    } catch (err) {
      console.warn("[pds-sync] sign-out revoke failed:", err);
    }
  }

  async createRecord(opts: {
    collection: string;
    record: Record<string, unknown>;
    rkey?: string;
    space?: SpaceRef;
  }): Promise<WriteResult> {
    const { did } = this.ctx();
    const res = await this.procedure<RawWrite>(
      opts.space ? "com.atproto.space.createRecord" : "com.atproto.repo.createRecord",
      { ...opts, repo: did },
    );
    return { uri: res.uri, cid: res.cid, rev: res.commit?.rev };
  }

  async putRecord(
    opts: {
      collection: string;
      rkey: string;
      record: Record<string, unknown>;
    } & Swap,
  ): Promise<WriteResult> {
    const { did } = this.ctx();
    const res = await this.procedure<RawWrite>(
      opts.space ? "com.atproto.space.putRecord" : "com.atproto.repo.putRecord",
      { ...opts, repo: did },
    );
    return { uri: res.uri, cid: res.cid, rev: res.commit?.rev };
  }

  async deleteRecord(opts: { collection: string; rkey: string } & Swap): Promise<{ rev?: string }> {
    const { did } = this.ctx();
    const res = await this.procedure<Partial<RawWrite>>(
      opts.space ? "com.atproto.space.deleteRecord" : "com.atproto.repo.deleteRecord",
      { ...opts, repo: did },
    );
    return { rev: res.commit?.rev };
  }

  async getRecord(opts: {
    collection: string;
    rkey: string;
    space?: SpaceRef;
  }): Promise<ListedRecord | null> {
    const { did } = this.ctx();
    try {
      const res = await this.query<{
        uri: string;
        cid?: string;
        value: Record<string, unknown>;
      }>(opts.space ? "com.atproto.space.getRecord" : "com.atproto.repo.getRecord", {
        ...opts,
        repo: did,
      });
      return {
        uri: res.uri,
        collection: opts.collection,
        rkey: opts.rkey,
        cid: res.cid ?? "",
        value: res.value,
      };
    } catch (err) {
      if (err instanceof XrpcError && (err.status === 404 || err.code === "RecordNotFound"))
        return null;
      throw err;
    }
  }

  async listRecords(opts: Listing): Promise<{ records: ListedRecord[]; cursor?: string }> {
    const { did } = this.ctx();
    const params = { ...opts, repo: did, limit: opts.limit ?? 50 };
    const { space } = opts;
    if (!space) {
      const res = await this.query<{
        records?: { uri: string; cid: string; value: Record<string, unknown> }[];
        cursor?: string;
      }>("com.atproto.repo.listRecords", params);
      return {
        records: (res.records ?? []).map((r) => {
          const [collection = "", rkey = ""] = r.uri.split("/").slice(-2);
          return { ...r, collection, rkey };
        }),
        cursor: res.cursor,
      };
    }
    const res = await this.query<{
      records: {
        collection: string;
        rkey: string;
        cid: string;
        value?: Record<string, unknown>;
      }[];
      cursor?: string;
    }>("com.atproto.space.listRecords", params);
    return {
      records: res.records.map((r) => ({
        ...r,
        uri: `${space}/${did}/${r.collection}/${r.rkey}`,
        value: r.value ?? {},
      })),
      cursor: res.cursor,
    };
  }

  async uploadBlob(bytes: ArrayBuffer | Uint8Array, mime: string): Promise<BlobRef> {
    const { rpc } = this.ctx();
    const nsid = "com.atproto.repo.uploadBlob";
    const res = await rpc.post(nsid, {
      input: new Blob([bytes as BlobPart], { type: mime }),
      as: "json",
    });
    return unwrap<{ blob: BlobRef }>(res, nsid).blob;
  }

  async describeServer(): Promise<{ blobUploadLimit?: number }> {
    return this.query("com.atproto.server.describeServer", {});
  }

  async createSpace(opts: { spaceType: string; skey?: string }): Promise<SpaceRef> {
    const res = await this.procedure<{ space: SpaceRef }>("com.atproto.space.createSpace", {
      ...opts,
      policy: { $type: "com.atproto.personalspace.policy" },
    });
    return res.space;
  }

  async listSpaces(opts: {
    spaceType?: string;
    limit?: number;
    cursor?: string;
  }): Promise<{ spaces: SpaceView[]; cursor?: string }> {
    const { did } = this.ctx();
    return this.query("com.atproto.space.listSpaces", { ...opts, spaceDid: did });
  }

  async listRepoOps(
    space: SpaceRef,
    opts: { since?: string; limit?: number; cursor?: string },
  ): Promise<{ ops: RepoOp[]; rev: string; cursor?: string }> {
    const { did } = this.ctx();
    const res = await this.query<{
      ops: RepoOp[];
      commit: { rev: string };
      cursor?: string;
    }>("com.atproto.space.listRepoOps", { ...opts, space, repo: did });
    return { ops: res.ops, rev: res.commit.rev, cursor: res.cursor };
  }

  async latestRev(space: SpaceRef): Promise<string> {
    const { did } = this.ctx();
    const res = await this.query<{ commit: { rev: string } }>("com.atproto.space.getLatestCommit", {
      space,
      repo: did,
    });
    return res.commit.rev;
  }

  async getBlob(space: SpaceRef, cid: string): Promise<Uint8Array> {
    const { rpc, did } = this.ctx();
    const nsid = "com.atproto.space.getBlob";
    const res = await rpc.get(nsid, {
      params: { space, repo: did, cid },
      as: "bytes",
    });
    return unwrap<Uint8Array>(res, nsid);
  }

  useHandler(did: string, handler: FetchHandlerObject): void {
    this.agent = null;
    this.connect(did, handler);
  }

  private attach(agent: OAuthUserAgent): void {
    this.agent = agent;
    this.connect(agent.sub, {
      handle: async (pathname, init) => {
        const res = await agent.handle(pathname, init);
        if (isInvalidToken(res) && (await refreshRefused(agent))) {
          this.expire(agent);
        }
        return res;
      },
    });
  }

  private connect(did: string, handler: FetchHandlerObject): void {
    const watched: FetchHandlerObject = {
      handle: async (pathname, init) => {
        const res = await handler.handle(pathname, init);
        this.setRateLimit(res.status === 429 ? rateLimitReset(res) : null);
        return res;
      },
    };
    this.rpc = new Client({
      handler: retryFetchHandler({
        handler: watched,
        shouldRetry: (res) => res.status === 429 || res.status >= 500,
      }),
    });
    if (this.#did !== did) this.#handle = null;
    this.#did = did;
    this.setState("signedIn");
  }

  private expire(agent: OAuthUserAgent): void {
    if (this.agent !== agent) return;
    this.agent = null;
    this.rpc = null;
    this.setState("expired");
  }

  private setRateLimit(until: Date | null): void {
    if (until?.getTime() === this.#rateLimitedUntil?.getTime()) return;
    this.#rateLimitedUntil = until;
    for (const listener of this.rateLimitListeners) listener(until);
  }

  private setState(state: SessionState): void {
    if (this.#state === state) return;
    this.#state = state;
    for (const listener of this.listeners) listener(state);
  }

  private async ensureHandle(): Promise<void> {
    if (!this.rpc || !this.#did) return;
    try {
      const res = await this.query<{ handle?: unknown }>("com.atproto.repo.describeRepo", {
        repo: this.#did,
      });
      if (typeof res.handle === "string") this.#handle = res.handle;
    } catch (err) {
      console.warn("[pds-sync] couldn't resolve handle:", err);
    }
  }

  private ctx(): { rpc: Raw; did: string } {
    if (this.#state === "expired") throw new SessionExpiredError();
    if (!this.rpc || !this.#did) {
      throw new Error("Not signed in.");
    }
    return { rpc: this.rpc, did: this.#did };
  }

  private async query<T>(nsid: string, params: Record<string, unknown>): Promise<T> {
    const res = await this.ctx().rpc.get(nsid, { params, as: "json" });
    return unwrap<T>(res, nsid);
  }

  private async procedure<T>(nsid: string, input: Record<string, unknown>): Promise<T> {
    const res = await this.ctx().rpc.post(nsid, { input, as: "json" });
    return unwrap<T>(res, nsid);
  }
}

function unwrap<T>(res: RawResponse, nsid: string): T {
  if (res.ok) return res.data as T;
  const { error, message } = res.data ?? {};
  throw new XrpcError(
    error,
    res.status,
    `${nsid} (${res.status}): ${message ?? error ?? "request failed"}`,
  );
}

function rateLimitReset(res: Response): Date {
  const retryAfter = res.headers.get("retry-after");
  const seconds = Number(retryAfter);
  if (retryAfter !== null && Number.isFinite(seconds)) return new Date(Date.now() + seconds * 1000);
  const date = retryAfter === null ? Number.NaN : Date.parse(retryAfter);
  if (!Number.isNaN(date)) return new Date(date);
  return parseRateLimitHeaders(res.headers)?.reset ?? new Date(Date.now() + 60_000);
}

function isInvalidToken(res: Response): boolean {
  return (
    res.status === 401 &&
    (res.headers.get("www-authenticate") ?? "").includes('error="invalid_token"')
  );
}

// The agent swallows a failed refresh and returns the 401, so retry it to tell a dead session from a network blip.
async function refreshRefused(agent: OAuthUserAgent): Promise<boolean> {
  try {
    await agent.getSession({ staleAccessToken: agent.session.token.access });
    return false;
  } catch (err) {
    return err instanceof TokenRefreshError;
  }
}
