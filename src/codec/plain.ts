import type { Payload } from "../remote/remote";
import { type Codec, type RecordState, blobsOf } from "./codec";
import { ENVELOPE_START, openEnvelope, sealEnvelope } from "./envelope";

export class PlainCodec implements Codec {
  owns(payload: Payload): boolean {
    return payload.bytes[0] === ENVELOPE_START;
  }

  async encode(_rkey: string, state: RecordState): Promise<Payload> {
    return { bytes: sealEnvelope(state), blobs: blobsOf(state) };
  }

  async decode(_rkey: string, payload: Payload): Promise<RecordState> {
    return openEnvelope(payload.bytes);
  }

  async sealBlob(_rkey: string, data: Uint8Array): Promise<Uint8Array> {
    return data;
  }

  async openBlob(_rkey: string, data: Uint8Array): Promise<Uint8Array> {
    return data;
  }
}
