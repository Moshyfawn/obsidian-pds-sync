const S32 = "234567abcdefghijklmnopqrstuvwxyz";

let lastMicros = 0;

export function tid(nowMs = Date.now()): string {
  lastMicros = Math.max(nowMs * 1000, lastMicros + 1);
  const clock = crypto.getRandomValues(new Uint16Array(1))[0] & 1023;
  let value = (BigInt(lastMicros) << 10n) | BigInt(clock);
  let out = "";
  for (let i = 0; i < 13; i++) {
    out = S32[Number(value & 31n)] + out;
    value >>= 5n;
  }
  return out;
}
