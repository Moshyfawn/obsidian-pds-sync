import type { Payload } from "../remote/remote";
import { associatedData, importAesKey, isSealed, open, seal } from "./aead";
import { type Codec, type RecordState, blobsOf } from "./codec";
import { openEnvelope, sealEnvelope } from "./envelope";

export class EncryptingCodec implements Codec {
  private readonly key: Promise<CryptoKey>;

  constructor(
    vaultKey: Uint8Array,
    private readonly vaultId: string,
  ) {
    this.key = importAesKey(vaultKey);
  }

  owns(payload: Payload): boolean {
    return isSealed(payload.bytes);
  }

  async encode(rkey: string, state: RecordState): Promise<Payload> {
    return {
      bytes: await seal(
        await this.key,
        sealEnvelope(state),
        associatedData(this.vaultId, rkey, "record"),
      ),
      blobs: blobsOf(state),
    };
  }

  async decode(rkey: string, payload: Payload): Promise<RecordState> {
    return openEnvelope(
      await open(await this.key, payload.bytes, associatedData(this.vaultId, rkey, "record")),
    );
  }

  async sealBlob(rkey: string, data: Uint8Array): Promise<Uint8Array> {
    return seal(await this.key, data, associatedData(this.vaultId, rkey, "blob"));
  }

  async openBlob(rkey: string, data: Uint8Array): Promise<Uint8Array> {
    return open(await this.key, data, associatedData(this.vaultId, rkey, "blob"));
  }
}
