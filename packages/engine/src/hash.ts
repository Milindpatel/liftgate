const encoder = new TextEncoder();

/** MurmurHash3 (x86, 32-bit) over the UTF-8 bytes of `input`. Returns an unsigned 32-bit integer. */
export function murmur3(input: string, seed = 0): number {
  const data = encoder.encode(input);
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const c1 = 0xcc9e2d51;
  const c2 = 0x1b873593;
  const blocks = data.length >>> 2;
  let h = seed | 0;

  for (let i = 0; i < blocks; i++) {
    let k = view.getInt32(i * 4, true);
    k = Math.imul(k, c1);
    k = (k << 15) | (k >>> 17);
    h ^= Math.imul(k, c2);
    h = (h << 13) | (h >>> 19);
    h = (Math.imul(h, 5) + 0xe6546b64) | 0;
  }

  const tail = blocks * 4;
  const remaining = data.length - tail;
  if (remaining > 0) {
    let k = 0;
    for (let i = remaining - 1; i >= 0; i--) k = (k << 8) | view.getUint8(tail + i);
    k = Math.imul(k, c1);
    k = (k << 15) | (k >>> 17);
    h ^= Math.imul(k, c2);
  }

  h ^= data.length;
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b);
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35);
  h ^= h >>> 16;
  return h >>> 0;
}

/** Number of slots in a layer. One bucket is 0.01% of traffic. */
export const BUCKETS = 10_000;

/** Maps a salted unit id to [0, 1). */
export function unitInterval(salt: string, unitId: string): number {
  return murmur3(`${salt}:${unitId}`) / 2 ** 32;
}

export function bucketOf(salt: string, unitId: string): number {
  return Math.floor(unitInterval(salt, unitId) * BUCKETS);
}
