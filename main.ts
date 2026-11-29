// png-squeeze-01 entry: lossless PNG re-encoder for 1280x720 RGBA screenshots.
// Screens every candidate form (palette count/luminance, grey, RGB, RGBA, tRNS key)
// and filter choice (fixed, minsum, pairs, brute) with cheap deflate, then writes the
// winner recompressed at level 9 across deflate strategies. Deterministic, no clock reads.
import { deflateSync, inflateSync, constants } from 'node:zlib';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

const ZD = constants.Z_DEFAULT_STRATEGY, ZF = constants.Z_FILTERED, ZR = constants.Z_RLE, ZH = constants.Z_FIXED;

function crc32(buf: Uint8Array, start = 0, end = buf.length): number {
  let c = 0xffffffff;
  for (let i = start; i < end; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return ~c >>> 0;
}

function chunk(type: string, data: Uint8Array): Uint8Array {
  const b = new Uint8Array(12 + data.length);
  const v = new DataView(b.buffer);
  v.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) b[4 + i] = type.charCodeAt(i);
  b.set(data, 8);
  v.setUint32(8 + data.length, crc32(b, 4, 8 + data.length));
  return b;
}

function ihdr(w: number, h: number, ct: number): Uint8Array {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, w); v.setUint32(4, h);
  d[8] = 8; d[9] = ct;
  return d;
}

/** Stored PNG -> raw RGBA (its zlib stream holds unfiltered rows). */
function parseStored(buf: Uint8Array): { w: number; h: number; raw: Uint8Array } {
  const v = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  let off = 8, w = 0, h = 0;
  const parts: Uint8Array[] = [];
  while (off < buf.length) {
    const len = v.getUint32(off);
    const t = String.fromCharCode(buf[off + 4], buf[off + 5], buf[off + 6], buf[off + 7]);
    if (t === 'IHDR') { w = v.getUint32(off + 8); h = v.getUint32(off + 12); }
    else if (t === 'IDAT') parts.push(buf.subarray(off + 8, off + 8 + len));
    off += 12 + len;
  }
    const inflated = inflateAll(Buffer.concat(parts.map((p) => Buffer.from(p))));
  // Each row in the stored stream is its filter byte followed by the pixel row; keep only the pixels.
  const stride = w * 4;
  const raw = new Uint8Array(h * stride);
  for (let y = 0; y < h; y++)
    raw.set(inflated.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1)), y * stride);
  return { w, h, raw };
}

function inflateAll(b: Buffer): Buffer { return inflateSync(b); }

function filterRowInto(t: number, cur: Uint8Array, prev: Uint8Array | null, bpp: number, out: Uint8Array): void {
  const stride = cur.length;
  if (t === 0) { out.set(cur); return; }
  for (let x = 0; x < stride; x++) {
    const a = x >= bpp ? cur[x - bpp] : 0;
    const b = prev ? prev[x] : 0;
    const c = prev && x >= bpp ? prev[x - bpp] : 0;
    const p = cur[x];
    let val: number;
    if (t === 1) val = p - a;
    else if (t === 2) val = p - b;
    else if (t === 3) val = p - ((a + b) >> 1);
    else {
      const pp = a + b - c;
      const pa = Math.abs(pp - a), pb = Math.abs(pp - b), pc = Math.abs(pp - c);
      val = p - (pa <= pb && pa <= pc ? a : pb <= pc ? b : c);
    }
    out[x] = val & 255;
  }
}

function signedSum(row: Uint8Array): number {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

function pairsCost(row: Uint8Array, seen: Uint32Array, stamp: number): number {
  let n = 0;
  for (let i = 1; i < row.length; i++) {
    const pair = (row[i - 1] << 8) | row[i];
    if (seen[pair] !== stamp) { seen[pair] = stamp; n++; }
  }
  return n;
}

/**
 * Filter the samples (height rows of width*bpp) by `choice`: a filter number for every
 * row, or 'minsum', 'pairs', or 'brute' (per-row cheapest by a level-4 deflate with the
 * preceding 32 KiB as dictionary). Written into raw (height*(stride+1) bytes).
 */
function filtered(samples: Uint8Array, stride: number, height: number, bpp: number,
  choice: number | string, raw: Uint8Array): Uint8Array {
  const trials: Uint8Array[] = [];
  for (let t = 0; t < 5; t++) { const r = new Uint8Array(stride + 1); r[0] = t; trials.push(r); }
  const seen = new Uint32Array(65536);
  for (let y = 0; y < height; y++) {
    const at = y * (stride + 1);
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y > 0 ? samples.subarray((y - 1) * stride, y * stride) : null;
    if (typeof choice === 'number') {
      raw[at] = choice;
      filterRowInto(choice, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
      continue;
    }
    let type = 0, best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRowInto(t, cur, prev, bpp, trials[t].subarray(1));
      let cost: number;
      if (choice === 'minsum') cost = signedSum(trials[t].subarray(1));
      else if (choice === 'pairs') cost = pairsCost(trials[t].subarray(1), seen, y + 1);
      else {
        const before = at > 0 ? raw.subarray(Math.max(0, at - 32768), at) : null;
        cost = before === null
          ? deflateSync(Buffer.from(trials[t]), { level: 4, memLevel: 9 }).length
          : deflateSync(Buffer.from(trials[t]), { level: 4, memLevel: 9, dictionary: Buffer.from(before) }).length;
      }
      if (cost < best) { best = cost; type = t; }
    }
    raw.set(trials[type], at);
  }
  return raw;
}

/** Colour census: every pixel grey? every pixel opaque? at most 256 distinct colours? */
function analyse(rgba: Uint8Array): { opaque: boolean; grey: boolean; colours: Map<number, number> | null } {
  const n = rgba.length >>> 2;
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  let opaque = true, grey = true, many = false;
  const counts = new Map<number, number>();
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const k = counts.get(u32[i]);
      if (k === undefined) { if (counts.size === 256) many = true; else counts.set(u32[i], 1); }
      else counts.set(u32[i], k + 1);
    }
  }
  return { opaque, grey, colours: many ? null : counts };
}

/** Palette form: transparent entries first, then by count or luminance. */
function paletteForm(rgba: Uint8Array, counts: Map<number, number>, order: 'count' | 'luminance') {
  const cols = [...counts.keys()].map((c) => {
        const b4 = new Uint8Array(Uint32Array.of(c).buffer);
    return { word: c, rgba: [b4[0], b4[1], b4[2], b4[3]] as number[], count: counts.get(c)! };
  });
  const lum = (c: number[]) => 299 * c[0] + 587 * c[1] + 114 * c[2];
  const entries = cols.sort((x, y) => {
    const ta = x.rgba[3] === 255 ? 1 : 0, tb = y.rgba[3] === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.rgba[3] !== y.rgba[3]) return x.rgba[3] - y.rgba[3];
    if (order === 'luminance') return lum(x.rgba) - lum(y.rgba) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
  const index = new Map(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transCount = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.rgba[0]; plte[i * 3 + 1] = c.rgba[1]; plte[i * 3 + 2] = c.rgba[2];
    if (c.rgba[3] !== 255) transCount = i + 1;
  });
  const trns = transCount === 0 ? null : Uint8Array.from(entries.slice(0, transCount), (c) => c.rgba[3]);
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, rgba.length >>> 2);
  const indices = new Uint8Array(u32.length);
  for (let i = 0; i < u32.length; i++) indices[i] = index.get(u32[i])!;
  return { plte, trns, indices };
}

/** The one fully transparent key value (grey or RGB) usable for tRNS, or null. */
function transparentKey(rgba: Uint8Array, grey: boolean): number | null {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return null;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v; else if (key !== v) return null;
  }
  if (key === -1) return null;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return null;
  }
  return key;
}

function samplesOf(rgba: Uint8Array, ct: number): Uint8Array {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) { out[s] = rgba[d]; out[s + 1] = rgba[d + 3]; }
    else { out[s] = rgba[d]; out[s + 1] = rgba[d + 1]; out[s + 2] = rgba[d + 2]; }
  }
  return out;
}

const CHANNEL_FILTERS: (number | string)[] = [0, 1, 2, 3, 4, 'minsum', 'pairs', 'brute'];

function formsOf(rgba: Uint8Array) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms: { ct: number; bpp: number; samples: Uint8Array; plte: Uint8Array | null; trns: Uint8Array | null; filters: (number | string)[] }[] = [];
  if (colours !== null) {
    for (const order of ['count', 'luminance'] as const) {
      const p = paletteForm(rgba, colours, order);
      forms.push({ ct: 3, bpp: 1, samples: p.indices, plte: p.plte, trns: p.trns,
        filters: order === 'count' ? [0] : [0, 'minsum', 'brute'] });
    }
    if (!grey) return forms;
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct: number;
  let trns: Uint8Array | null = null;
  if (grey) { ct = opaque || key !== null ? 0 : 4; if (key !== null) trns = Uint8Array.of(0, key); }
  else { ct = opaque || key !== null ? 2 : 6; if (key !== null) trns = Uint8Array.of(0, key >>> 16 & 255, 0, key >>> 8 & 255, 0, key & 255); }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct]!;
  forms.push({ ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns, filters: CHANNEL_FILTERS });
  return forms;
}

function chunkBytes(plte: Uint8Array | null, trns: Uint8Array | null): number {
  return (plte === null ? 0 : 12 + plte.length) + (trns === null ? 0 : 12 + trns.length);
}

/** Screen all forms/filters, then recompress the winner's data at level 9 across strategies. */
function compressImage(rgba: Uint8Array, w: number, h: number): Uint8Array {
  const forms = formsOf(rgba);
  let best: { data: Uint8Array; ct: number; plte: Uint8Array | null; trns: Uint8Array | null; bytes: number } | null = null;
  let spare: Uint8Array | null = null;
  for (const form of forms) {
    const size = h * (w * form.bpp + 1);
    const chunks = chunkBytes(form.plte, form.trns);
    for (const choice of form.filters) {
      const raw = spare !== null && spare.length === size ? spare : new Uint8Array(size);
      filtered(form.samples, w * form.bpp, h, form.bpp, choice, raw);
      spare = null;
      const z = deflateSync(Buffer.from(raw), { level: 6, memLevel: 8, strategy: ZD });
      const bytes = z.length + chunks;
      if (best === null || bytes < best.bytes) {
        if (best !== null) spare = best.data;
        best = { data: raw, ct: form.ct, plte: form.plte, trns: form.trns, bytes };
      } else spare = raw;
    }
  }
  // Final compression of the winner at level 9 across strategies.
  const candidates: { s: number }[] = [{ s: ZD }, { s: ZF }, { s: ZR }, { s: ZH }];
  let zbest: Uint8Array | null = null;
  for (const c of candidates) {
    const z = deflateSync(Buffer.from(best!.data), { level: 9, memLevel: 9, strategy: c.s });
    if (zbest === null || z.length < zbest.length) zbest = new Uint8Array(z.buffer, z.byteOffset, z.length);
  }
  const parts = [chunk('IHDR', ihdr(w, h, best!.ct))];
  if (best!.plte) parts.push(chunk('PLTE', best!.plte));
  if (best!.trns) parts.push(chunk('tRNS', best!.trns));
  parts.push(chunk('IDAT', zbest!));
  parts.push(chunk('IEND', new Uint8Array(0)));
  let total = 8; for (const p of parts) total += p.length;
  const out = new Uint8Array(total);
  out.set([137, 80, 78, 71, 13, 10, 26, 10], 0);
  let at = 8;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
}

for (const id of readdirSync(I).sort()) {
  const buf = readFileSync(join(I, id, 'image.png'));
  const { w, h, raw } = parseStored(new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength));
  const png = compressImage(raw, w, h);
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), png);
}
