export interface BlobRef {
  cid: string;
  size: number;
}

export interface Payload {
  bytes: Uint8Array;
  blobs: BlobRef[];
}

export interface RemoteRecord {
  rkey: string;
  payload: Payload;
}

export type RemoteOp =
  | { type: "put"; rkey: string; payload: Payload }
  | { type: "delete"; rkey: string };

export type RemoteChanges =
  | { truncated: false; rev: string; ops: RemoteOp[] }
  | { truncated: true };

export interface RemoteListing {
  rev: string;
  records: RemoteRecord[];
}

export interface Remote {
  put(rkey: string, payload: Payload): Promise<void>;
  delete(rkey: string): Promise<void>;
  changesSince(rev: string): Promise<RemoteChanges>;
  listAll(): Promise<RemoteListing>;
  blobLimit(): Promise<number>;
  putBlob(data: Uint8Array): Promise<BlobRef>;
  getBlob(ref: BlobRef): Promise<Uint8Array>;
}
