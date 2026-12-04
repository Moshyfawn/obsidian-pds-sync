import type { Codec } from "../codec/codec";
import { PlainCodec } from "../codec/plain";
import { MemoryIndexStore } from "../indexStore/memory";
import type { Remote } from "../remote/remote";
import { MemoryVault } from "../vault/memory";
import { createSyncEngine } from "./engine";

export function simulatedDevice(
  remote: Remote,
  deviceName: string,
  codec: Codec = new PlainCodec(),
  rules?: (path: string, data: Uint8Array) => boolean,
  configDir?: string,
) {
  const vault = new MemoryVault(rules, configDir);
  const index = new MemoryIndexStore();
  const engine = createSyncEngine(
    { vault, remote, index, codec },
    { deviceName: () => deviceName },
  );
  return { vault, index, engine };
}
