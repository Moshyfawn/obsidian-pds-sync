import type { Payload } from "../remote/remote";
import { type Codec, type RecordState, blobsOf } from "./codec";

export class MixedCodec implements Codec {
  private readonly readers: Codec[];
  private readonly blobReaders = new Map<string, Codec>();

  constructor(
    private readonly writer: Codec,
    others: Codec[],
    private readonly admits: (reader: Codec) => boolean = () => true,
  ) {
    this.readers = [writer, ...others];
  }

  owns(payload: Payload): boolean {
    return this.writer.owns(payload);
  }

  encode(rkey: string, state: RecordState): Promise<Payload> {
    return this.writer.encode(rkey, state);
  }

  async decode(rkey: string, payload: Payload): Promise<RecordState> {
    const reader = this.readers.find((codec) => codec.owns(payload));
    if (!reader) throw new Error("This record uses an encryption mode this device can't read yet");
    if (!this.admits(reader)) throw new Error("This record isn't in this vault's encryption mode");
    const state = await reader.decode(rkey, payload);
    if (blobsOf(state).length > 0) this.blobReaders.set(rkey, reader);
    return state;
  }

  sealBlob(rkey: string, data: Uint8Array): Promise<Uint8Array> {
    return this.writer.sealBlob(rkey, data);
  }

  openBlob(rkey: string, data: Uint8Array): Promise<Uint8Array> {
    return (this.blobReaders.get(rkey) ?? this.writer).openBlob(rkey, data);
  }
}
