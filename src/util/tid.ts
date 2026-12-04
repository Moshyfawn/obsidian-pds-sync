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

export function tidTime(value: string): Date | null {
  if (!/^[2-7a-j][2-7a-z]{12}$/.test(value)) return null;
  let bits = 0n;
  for (const char of value) bits = (bits << 5n) | BigInt(S32.indexOf(char));
  return new Date(Number(bits >> 10n) / 1000);
}
