import { inflateSync } from 'node:zlib';

/**
 * Perceptual hash for Environment Snapshots (F-PRV-4, §18.4 screenshot policy): a 64-bit DCT pHash of a small
 * viewport capture, computed locally so every snapshot carries one and the full image is attached only when the
 * hash changed beyond a threshold (or the agent asks).
 */

/** Grayscale pixels of a non-interlaced 8-bit PNG (gray, gray+alpha, RGB, RGBA), as produced by CDP captures. */
export function decodePngGray(png: Buffer): { w: number; h: number; px: Float64Array } {
  if (png.readUInt32BE(0) !== 0x89504e47) throw new Error('not a PNG');
  let off = 8, w = 0, h = 0, depth = 0, color = 0, interlace = 0;
  const idat: Buffer[] = [];
  while (off < png.length) {
    const len = png.readUInt32BE(off);
    const type = png.toString('latin1', off + 4, off + 8);
    const data = png.subarray(off + 8, off + 8 + len);
    if (type === 'IHDR') { w = data.readUInt32BE(0); h = data.readUInt32BE(4); depth = data[8]; color = data[9]; interlace = data[12]; }
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
    off += 12 + len;
  }
  const channels = ({ 0: 1, 2: 3, 4: 2, 6: 4 } as Record<number, number>)[color];
  if (depth !== 8 || !channels || interlace) throw new Error(`unsupported PNG (depth ${depth}, color ${color}, interlace ${interlace})`);
  const raw = inflateSync(Buffer.concat(idat));
  const stride = w * channels;
  const cur = Buffer.alloc(stride), prev = Buffer.alloc(stride);
  const px = new Float64Array(w * h);
  for (let y = 0; y < h; y++) {
    const filter = raw[y * (stride + 1)];
    const line = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    for (let i = 0; i < stride; i++) {
      const a = i >= channels ? cur[i - channels] : 0, b = prev[i], c = i >= channels ? prev[i - channels] : 0;
      let v = line[i];
      if (filter === 1) v += a;
      else if (filter === 2) v += b;
      else if (filter === 3) v += (a + b) >> 1;
      else if (filter === 4) { const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c); v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c; }
      cur[i] = v & 255;
    }
    for (let x = 0; x < w; x++) {
      const o = x * channels;
      px[y * w + x] = channels >= 3 ? 0.299 * cur[o] + 0.587 * cur[o + 1] + 0.114 * cur[o + 2] : cur[o];
    }
    cur.copy(prev);
  }
  return { w, h, px };
}

const N = 32;
const COS = Array.from({ length: N }, (_, u) => Array.from({ length: N }, (_, x) => Math.cos(((2 * x + 1) * u * Math.PI) / (2 * N))));

/** 64-bit pHash (16 hex chars): area-resample to 32×32, 2-D DCT, top-left 8×8 low frequencies vs their median. */
export function phashPng(png: Buffer): string {
  const { w, h, px } = decodePngGray(png);
  const small = new Float64Array(N * N);
  for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) {
    const x0 = Math.floor((x * w) / N), x1 = Math.max(x0 + 1, Math.floor(((x + 1) * w) / N));
    const y0 = Math.floor((y * h) / N), y1 = Math.max(y0 + 1, Math.floor(((y + 1) * h) / N));
    let s = 0, n = 0;
    for (let yy = y0; yy < Math.min(y1, h); yy++) for (let xx = x0; xx < Math.min(x1, w); xx++) { s += px[yy * w + xx]; n++; }
    small[y * N + x] = n ? s / n : 0;
  }
  const coeffs: number[] = [];
  for (let u = 0; u < 8; u++) for (let v = 0; v < 8; v++) {
    let s = 0;
    for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) s += small[y * N + x] * COS[u][y] * COS[v][x];
    coeffs.push(s);
  }
  const ac = coeffs.slice(1);
  const median = [...ac].sort((a, b) => a - b)[Math.floor(ac.length / 2)];
  let bits = 0n;
  for (const c of coeffs) bits = (bits << 1n) | (c > median ? 1n : 0n);
  return bits.toString(16).padStart(16, '0');
}

/** Fraction of differing bits between two pHashes (0 = identical, 1 = all 64 bits differ). */
export function phashDistance(a: string, b: string): number {
  let x = BigInt(`0x${a}`) ^ BigInt(`0x${b}`), n = 0;
  while (x) { n += Number(x & 1n); x >>= 1n; }
  return n / 64;
}
