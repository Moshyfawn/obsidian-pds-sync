import { beforeAll, describe, expect, test } from "bun:test";
import { AtpClient, type SpaceRef } from "../atproto/client";
import { MemoryRemote } from "./memory";
import type { Payload, Remote, RemoteChanges } from "./remote";
import { SpaceRemote, createVaultSpace } from "./space";

const MiB = 1024 * 1024;
const text = (s: string) => new TextEncoder().encode(s);
const payload = (s: string, blobs: Payload["blobs"] = []): Payload => ({ bytes: text(s), blobs });
const shown = (changes: RemoteChanges) =>
  changes.truncated
    ? "truncated"
    : changes.ops.map((op) =>
        op.type === "put"
          ? `put ${op.rkey} ${new TextDecoder().decode(op.payload.bytes)}`
          : `delete ${op.rkey}`,
      );

interface Subject {
  remote: Remote;
  resetLog: () => Promise<void>;
}

function remoteContract(
  name: string,
  subject: () => Promise<Subject>,
  options: { skip?: boolean; timeout?: number } = {},
) {
  describe.skipIf(options.skip ?? false)(`remote port contract (${name})`, () => {
    let remote: Remote;
    let resetLog: () => Promise<void>;
    beforeAll(async () => {
      ({ remote, resetLog } = await subject());
    }, options.timeout);

    test(
      "changes since a rev carry the latest op per record, own writes included, until the log is reset",
      async () => {
        const empty = await remote.listAll();
        expect(empty.records).toEqual([]);
        expect(await remote.changesSince(empty.rev)).toMatchObject({ truncated: false, ops: [] });

        await remote.put("a", payload("a1"));
        await remote.put("b", payload("b1"));
        await remote.put("a", payload("a2"));
        await remote.put("c", payload("c1"));
        await remote.delete("c");
        await remote.delete("never-written");
        const changes = await remote.changesSince(empty.rev);
        expect(shown(changes)).toEqual(["put b b1", "put a a2", "delete c"]);

        const listing = await remote.listAll();
        expect(
          listing.records
            .map((r) => [r.rkey, new TextDecoder().decode(r.payload.bytes)])
            .sort(([a], [b]) => a.localeCompare(b)),
        ).toEqual([
          ["a", "a2"],
          ["b", "b1"],
        ]);
        expect(listing.rev).toBe((changes as { rev: string }).rev);
        expect(await remote.changesSince(listing.rev)).toMatchObject({
          truncated: false,
          rev: listing.rev,
          ops: [],
        });

        await remote.delete("b");
        await remote.put("a", payload("a3"));
        expect(shown(await remote.changesSince(listing.rev))).toEqual(["delete b", "put a a3"]);

        await resetLog();
        expect(await remote.changesSince(listing.rev)).toEqual({ truncated: true });
        const relisted = await remote.listAll();
        expect(await remote.changesSince(relisted.rev)).toMatchObject({
          truncated: false,
          ops: [],
        });
      },
      options.timeout,
    );

    test(
      "blobs round-trip through the records that reference them, up to the blob limit",
      async () => {
        const data = crypto.getRandomValues(new Uint8Array(100_000));
        const ref = await remote.putBlob(data);
        expect(ref.size).toBe(data.length);
        const before = (await remote.listAll()).rev;
        await remote.put("with-blob", payload("header", [ref]));

        const changes = await remote.changesSince(before);
        const op = changes.truncated ? undefined : changes.ops.find((o) => o.rkey === "with-blob");
        expect(op?.type === "put" && op.payload.blobs).toEqual([ref]);
        const listed = (await remote.listAll()).records.find((r) => r.rkey === "with-blob");
        expect(listed?.payload.blobs).toEqual([ref]);
        expect(await remote.getBlob(ref)).toEqual(data);

        const limit = await remote.blobLimit();
        expect(limit).toBeGreaterThan(64 * 1024);
        await expect(remote.putBlob(new Uint8Array(limit + 1))).rejects.toThrow();
      },
      options.timeout,
    );
  });
}

remoteContract("memory", async () => {
  const remote = new MemoryRemote({ blobLimit: 5 * MiB });
  return { remote, resetLog: async () => remote.resetLog() };
});

const PDS_URL = process.env.PDS_URL;

async function xrpc<T>(path: string, body: unknown, token?: string): Promise<T> {
  const res = await fetch(new URL(`/xrpc/${path}`, PDS_URL), {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(token && { authorization: `Bearer ${token}` }),
    },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`${path}: ${res.status} ${await res.text()}`);
  return (await res.json()) as T;
}

remoteContract(
  "space on a PDS",
  async () => {
    const name = `ct${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`;
    const { did, accessJwt } = await xrpc<{ did: string; accessJwt: string }>(
      "com.atproto.server.createAccount",
      {
        handle: `${name}.test`,
        email: `${name}@example.test`,
        password: crypto.randomUUID(),
      },
    );
    const client = new AtpClient(null);
    client.useHandler(did, {
      handle(pathname, init) {
        const headers = new Headers(init.headers);
        headers.set("authorization", `Bearer ${accessJwt}`);
        return fetch(new URL(pathname, PDS_URL), { ...init, headers });
      },
    });
    const space: SpaceRef = await createVaultSpace(client);
    return {
      remote: new SpaceRemote(client, space),
      resetLog: () => xrpc("com.atproto.space.clearRecords", { space, repo: did }, accessJwt),
    };
  },
  { skip: !PDS_URL, timeout: 60_000 },
);
