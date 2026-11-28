// Lossless PNG re-encoder: colour-type reduction, per-row filter choice and zlib level 9.
// Written from scratch for png-squeeze-01-run-20261127. Node 22, built-ins only, deterministic.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync, inflateSync } from 'node:zlib';

const INPUT = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

// ---------- CRC-32 (PNG) ----------
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    t[n] = c;
  }
  return t;
})();

function crc32(bytes, start, end) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

// ---------- PNG writing ----------
const SIG = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);

function chunkBytes(type, data) {
  const out = new Uint8Array(12 + data.length);
  const v = new DataView(out.buffer);
  v.setUint32(0, data.length);
  out[4] = type.charCodeAt(0); out[5] = type.charCodeAt(1);
  out[6] = type.charCodeAt(2); out[7] = type.charCodeAt(3);
  out.set(data, 8);
  v.setUint32(8 + data.length, crc32(out, 4, 8 + data.length));
  return out;
}

function ihdr(width, height, colourType) {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  d[8] = 8;
  d[9] = colourType;
  return d;
}

function pngOf(chunks) {
  let size = SIG.length;
  for (const c of chunks) size += c.length;
  const out = new Uint8Array(size);
  out.set(SIG, 0);
  let at = SIG.length;
  for (const c of chunks) { out.set(c, at); at += c.length; }
  return out;
}

// ---------- PNG decoding (to RGBA) ----------
const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

function decodePng(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8;
  let header = null;
  let palette = null;
  let trns = null;
  const idat = [];
  while (at < bytes.length) {
    const len = view.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') {
      header = { width: view.getUint32(at - len - 4 + 0) && new DataView(data.buffer, data.byteOffset, 13).getUint32(0), height: new DataView(data.buffer, data.byteOffset, 13).getUint32(4), colourType: data[9] };
    } else if (type === 'PLTE') palette = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
  }
  const { width, height, colourType } = header;
  const bpp = CHANNELS[colourType];
  const stride = width * bpp;
  const raw = inflateSync(idat.length === 1 ? idat[0] : Buffer.concat(idat));
  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const o = y * stride;
    const p = o - stride;
    if (ft === 0) samples.set(raw.subarray(src, src + stride), o);
    else if (ft === 1) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (i >= bpp ? samples[o + i - bpp] : 0);
    } else if (ft === 2) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (y > 0 ? samples[p + i] : 0);
    } else if (ft === 3) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (((i >= bpp ? samples[o + i - bpp] : 0) + (y > 0 ? samples[p + i] : 0)) >> 1);
    } else {
      for (let i = 0; i < stride; i++) {
        const a = i >= bpp ? samples[o + i - bpp] : 0;
        const b = y > 0 ? samples[p + i] : 0;
        const c = y > 0 && i >= bpp ? samples[p + i - bpp] : 0;
        samples[o + i] = raw[src + i] + paeth(a, b, c);
      }
    }
  }
  const n = width * height;
  const rgba = new Uint8Array(n * 4);
  if (colourType === 6) rgba.set(samples);
  else if (colourType === 2) {
    const key = trns === null ? -1 : (trns[1] << 16) | (trns[3] << 8) | trns[5];
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 3, d += 4) {
      rgba[d] = samples[s]; rgba[d + 1] = samples[s + 1]; rgba[d + 2] = samples[s + 2];
      rgba[d + 3] = ((samples[s] << 16) | (samples[s + 1] << 8) | samples[s + 2]) === key ? 0 : 255;
    }
  } else if (colourType === 0) {
    const key = trns === null ? -1 : trns[1];
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const g = samples[i];
      rgba[d] = rgba[d + 1] = rgba[d + 2] = g;
      rgba[d + 3] = g === key ? 0 : 255;
    }
  } else if (colourType === 4) {
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 2, d += 4) {
      rgba[d] = rgba[d + 1] = rgba[d + 2] = samples[s];
      rgba[d + 3] = samples[s + 1];
    }
  } else {
    const entries = palette.length / 3;
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const e = samples[i];
      rgba[d] = palette[e * 3]; rgba[d + 1] = palette[e * 3 + 1]; rgba[d + 2] = palette[e * 3 + 2];
      rgba[d + 3] = trns !== null && e < trns.length ? trns[e] : 255;
    }
  }
  return { width, height, rgba };
}

// ---------- Analysis ----------
function analyse(rgba) {
  const n = rgba.length >>> 2;
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  let opaque = true;
  let grey = true;
  const counts = new Map();
  let many = false;
  for (let i = 0; i < n; i++) {
    const d = i * 4;
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const c = u32[i];
      const k = counts.get(c);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(c, 1);
      } else counts.set(c, k + 1);
    }
  }
  let colours = null;
  if (!many) {
    colours = [...counts.entries()].map(([word, count]) => {
      const b = new Uint8Array(Uint32Array.of(word).buffer);
      return { r: b[0], g: b[1], b: b[2], a: b[3], word, count };
    });
  }
  return { opaque, grey, colours };
}

// One fully transparent colour the image may key with tRNS (all non-opaque pixels are that colour at alpha 0,
// and no opaque pixel has that colour). Returns the key value or null.
function transparentKey(rgba, grey) {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return null;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v;
    else if (key !== v) return null;
  }
  if (key === -1) return null;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return null;
  }
  return key;
}

// ---------- Forms ----------
function paletteForm(rgba, colours, order) {
  const lum = (c) => 299 * c.r + 587 * c.g + 114 * c.b;
  const entries = [...colours].sort((x, y) => {
    const ta = x.a === 255 ? 1 : 0;
    const tb = y.a === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.a !== y.a) return x.a - y.a;
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
  const index = new Map(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.r; plte[i * 3 + 1] = c.g; plte[i * 3 + 2] = c.b;
    if (c.a !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.a);
  const n = rgba.length >>> 2;
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) indices[i] = index.get(u32[i]);
  return { colourType: 3, bpp: 1, samples: indices, plte, trns };
}

function channelSamples(rgba, ct) {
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

function formsOf(rgba) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    forms.push(paletteForm(rgba, colours, 'count'));
    forms.push(paletteForm(rgba, colours, 'luminance'));
    if (!grey) return forms;
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct;
  let trns = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct];
  forms.push({ colourType: ct, bpp, samples: channelSamples(rgba, ct), plte: null, trns });
  return forms;
}

// ---------- Filtering ----------
function filterRowInto(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) { out.set(cur); return; }
  if (type === 1) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0);
    return;
  }
  if (type === 2) {
    if (prev === null) { out.set(cur); return; }
    for (let i = 0; i < n; i++) out[i] = cur[i] - prev[i];
    return;
  }
  if (type === 3) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev === null ? 0 : prev[i])) >> 1);
    return;
  }
  for (let i = 0; i < n; i++) {
    const a = i >= bpp ? cur[i - bpp] : 0;
    const b = prev === null ? 0 : prev[i];
    const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
    out[i] = cur[i] - paeth(a, b, c);
  }
}

function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

// Filter the whole image once into all five fixed-filter variants plus the per-row
// minsum variant (best of the five by signed sum). The old code re-filtered the image
// from scratch for every choice; this computes each filtered row once and reuses it for
// the fixed choices, minsum and the brute-force search, which all read the same bytes.
function filterAll(samples, width, height, bpp) {
  const stride = width * bpp;
  const raws = [];
  for (let t = 0; t < 5; t++) raws.push(new Uint8Array(height * (stride + 1)));
  const minsum = new Uint8Array(height * (stride + 1));
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    let bestType = 0;
    let bestSum = Infinity;
    for (let t = 0; t < 5; t++) {
      raws[t][at] = t;
      filterRowInto(t, cur, prev, bpp, raws[t].subarray(at + 1, at + 1 + stride));
      const sum = signedSum(raws[t].subarray(at + 1, at + 1 + stride));
      if (sum < bestSum) { bestSum = sum; bestType = t; }
    }
    minsum[at] = bestType;
    minsum.set(raws[bestType].subarray(at + 1, at + 1 + stride), at + 1);
  }
  return { fixed: raws, minsum };
}

// Optimal-parse deflate (zopfli-style, simplified): hash-chain LZ77 match finding,
// shortest-path parse with dynamic Huffman codes, fixed-size blocks. Deterministic.
// Returns a complete zlib stream (0x78DA header + adler32), or null on any internal failure.

const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];

// Length symbol index (0..28) for a match length 3..258.
const LEN_SYM = (() => {
  const a = new Uint8Array(259);
  for (let len = 3; len <= 258; len++) {
    let i = 0;
    while (i < 28 && LEN_BASE[i + 1] <= len) i++;
    a[len] = i;
  }
  return a;
})();

// Distance symbol index (0..29) for a distance 1..32768.
const DIST_SYM = (() => {
  const a = new Uint8Array(32769);
  for (let d = 1; d <= 32768; d++) {
    let i = 0;
    while (i < 29 && DIST_BASE[i + 1] <= d) i++;
    a[d] = i;
  }
  return a;
})();

const FIXED_LIT_LEN = (() => {
  const a = new Uint8Array(288);
  for (let i = 0; i < 288; i++) a[i] = i < 144 ? 8 : i < 256 ? 9 : i < 280 ? 7 : 8;
  return a;
})();
const FIXED_DIST_LEN = new Uint8Array(30).fill(5);

function adler32(data) {
  let a = 1, b = 0;
  for (let i = 0; i < data.length;) {
    const end = Math.min(data.length, i + 5552);
    for (; i < end; i++) { a += data[i]; b += a; }
    a %= 65521; b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

function reverseBits(code, len) {
  let r = 0;
  for (let i = 0; i < len; i++) { r = (r << 1) | ((code >> i) & 1); }
  return r;
}

// Length-limited Huffman code lengths from frequencies (zlib-style overflow fix).
function buildLengths(freq, maxBits) {
  const n = freq.length;
  const len = new Uint8Array(n);
  const syms = [];
  for (let i = 0; i < n; i++) if (freq[i] > 0) syms.push(i);
  if (syms.length === 0) return len;
  if (syms.length === 1) { len[syms[0]] = 1; return len; }
  // Heap of node indices; nodes: [freq, sym|-1, left, right] in parallel arrays.
  const nf = [];
  const ns = [];
  const nl = [];
  const nr = [];
  for (const s of syms) { nf.push(freq[s]); ns.push(s); nl.push(-1); nr.push(-1); }
  const heap = [];
  const hpush = (v) => {
    heap.push(v);
    let i = heap.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (nf[heap[p]] <= nf[heap[i]]) break;
      const t = heap[p]; heap[p] = heap[i]; heap[i] = t;
      i = p;
    }
  };
  const hpop = () => {
    const top = heap[0];
    const last = heap.pop();
    if (heap.length > 0) {
      heap[0] = last;
      let i = 0;
      for (;;) {
        const l = i * 2 + 1, r = l + 1;
        let m = i;
        if (l < heap.length && nf[heap[l]] < nf[heap[m]]) m = l;
        if (r < heap.length && nf[heap[r]] < nf[heap[m]]) m = r;
        if (m === i) break;
        const t = heap[m]; heap[m] = heap[i]; heap[i] = t;
        i = m;
      }
    }
    return top;
  };
  for (let i = 0; i < syms.length; i++) hpush(i);
  while (heap.length > 1) {
    const a = hpop(), b = hpop();
    const id = nf.length;
    nf.push(nf[a] + nf[b]); ns.push(-1); nl.push(a); nr.push(b);
    hpush(id);
  }
  const root = hpop();
  const depth = new Uint8Array(nf.length);
  const stack = [root];
  depth[root] = 0;
  const order = [root];
  while (stack.length > 0) {
    const v = stack.pop();
    if (ns[v] >= 0) continue;
    depth[nl[v]] = depth[v] + 1;
    depth[nr[v]] = depth[v] + 1;
    stack.push(nl[v]); stack.push(nr[v]);
    order.push(nl[v]); order.push(nr[v]);
  }
  // Count lengths, clamping to maxBits, and fix the Kraft overflow. depth is indexed by node id; the
  // leaf for syms[j] is node j, not node syms[j].
  const blCount = new Int32Array(maxBits + 2);
  let kraft = 0;
  for (let j = 0; j < syms.length; j++) {
    const s = syms[j];
    const d = depth[j] > maxBits ? maxBits : depth[j];
    len[s] = d;
    blCount[d]++;
    kraft += 1 << (maxBits - d);
  }
  const limit = 1 << maxBits;
  let overflow = kraft - limit;
  while (overflow > 0) {
    let bits = maxBits - 1;
    while (blCount[bits] === 0) bits--;
    blCount[bits]--;
    blCount[bits + 1] += 2;
    blCount[maxBits]--;
    overflow -= 1;
  }
  // Reassign: shortest lengths to the most frequent symbols.
  const byFreq = [...syms].sort((a, b) => freq[b] - freq[a] || a - b);
  let k = 0;
  for (let l = 1; l <= maxBits; l++) {
    for (let j = 0; j < blCount[l]; j++) len[byFreq[k++]] = l;
  }
  return len;
}

// Canonical Huffman codes from lengths; returns {codes, rev} with rev bit-reversed for LSB-first writing.
function canonicalCodes(len) {
  const max = Math.max(0, ...len);
  const blCount = new Uint16Array(max + 1);
  for (const l of len) if (l) blCount[l]++;
  const nextCode = new Uint16Array(max + 1);
  let code = 0;
  for (let b = 1; b <= max; b++) { code = (code + blCount[b - 1]) << 1; nextCode[b] = code; }
  const codes = new Uint16Array(len.length);
  const rev = new Uint16Array(len.length);
  for (let i = 0; i < len.length; i++) {
    if (len[i]) {
      codes[i] = nextCode[len[i]]++;
      rev[i] = reverseBits(codes[i], len[i]);
    }
  }
  return { codes, rev };
}

class BitWriter {
  constructor(capacity) {
    this.buf = new Uint8Array(Math.max(64, capacity));
    this.pos = 0;
    this.acc = 0;
    this.nbits = 0;
  }
  ensure(extra) {
    if (this.pos + extra + 8 > this.buf.length) {
      const nb = new Uint8Array(Math.max(this.buf.length * 2, this.pos + extra + 1024));
      nb.set(this.buf.subarray(0, this.pos));
      this.buf = nb;
    }
  }
  writeBits(value, count) {
    if (count === 0) return;
    this.ensure(4);
    this.acc |= (value & ((1 << count) - 1)) << this.nbits;
    this.nbits += count;
    while (this.nbits >= 8) {
      this.buf[this.pos++] = this.acc & 0xff;
      this.acc >>>= 8;
      this.nbits -= 8;
    }
  }
  finish() {
    if (this.nbits > 0) {
      this.ensure(1);
      this.buf[this.pos++] = this.acc & 0xff;
      this.acc = 0; this.nbits = 0;
    }
    return this.buf.subarray(0, this.pos);
  }
}

// Hash-chain longest-match finding over the whole input.
function findMatches(data) {
  const N = data.length;
  const bestLen = new Uint16Array(N);
  const bestDist = new Uint16Array(N);
  const head = new Int32Array(32768).fill(-1);
  const prev = new Int32Array(N);
  // Four shifted 32-bit views of the data, so a 4-byte window at any offset is one word load:
  // view s holds the data copied at byte offset (4 - s) % 4, so the word for position p
  // (p & 3 === s) is view[s][(p + offs[s]) >> 2]. Used only to measure match lengths faster;
  // every length the word loop approves is re-checked byte by byte at the end.
  const offs = [0, 3, 2, 1];
  const views = [];
  for (let s = 0; s < 4; s++) {
    const ab = new ArrayBuffer(N + 8);
    new Uint8Array(ab).set(data, offs[s]);
    views.push(new Uint32Array(ab));
  }
  for (let i = 0; i + 2 < N; i++) {
    const h = ((data[i] << 10) ^ (data[i + 1] << 5) ^ data[i + 2]) & 32767;
    let cand = head[h];
    let bl = 0, bd = 0;
    const maxLen = Math.min(258, N - i);
    let tries = 0;
    while (cand >= 0 && tries < 32) {
      const dist = i - cand;
      if (dist > 32768) break;
      // The hash is lossy: confirm the first three bytes really match before measuring.
      if (data[cand] === data[i] && data[cand + 1] === data[i + 1] && data[cand + 2] === data[i + 2]) {
        if (bl === 0 || (bl < maxLen && data[cand + bl] === data[i + bl])) {
          let len = 3;
          const si = (i + 3) & 3, sc = (cand + 3) & 3;
          const wI = views[si], wC = views[sc];
          let wi = (i + 3 + offs[si]) >> 2, wc = (cand + 3 + offs[sc]) >> 2;
          while (len + 4 <= maxLen) {
            if (wI[wi] !== wC[wc]) break;
            wi++; wc++; len += 4;
          }
          while (len < maxLen && data[cand + len] === data[i + len]) len++;
          if (len > bl || (len === bl && dist < bd)) {
            bl = len; bd = dist;
            if (len >= maxLen) break;
          }
        }
      }
      cand = prev[cand];
      tries++;
    }
    bestLen[i] = bl;
    bestDist[i] = bd;
    prev[i] = head[h];
    head[h] = i;
  }
  return { bestLen, bestDist };
}

const BLOCK = 131072;

// Shortest-path parse of one block. cost/choice are scratch arrays sized >= blockLen+1 / blockLen.
function parseBlock(data, start, end, bestLen, bestDist, litLen, distLen, lenCostL, distCostD, cost, choice) {
  const n = end - start;
  cost[n] = litLen[256];
  for (let i = n - 1; i >= 0; i--) {
    const pos = start + i;
    let best = litLen[data[pos]] + cost[i + 1];
    let ch = 0;
    const bl = bestLen[pos];
    if (bl >= 3) {
      const dc = distCostD[bestDist[pos]];
      const maxL = Math.min(bl, n - i);
      if (maxL >= 3) {
        let c = lenCostL[3] + dc + cost[i + 3];
        if (c < best) { best = c; ch = 3; }
        if (maxL !== 3) {
          c = lenCostL[maxL] + dc + cost[i + maxL];
          if (c < best) { best = c; ch = maxL; }
        }
      }
    }
    cost[i] = best;
    choice[i] = ch;
  }
}

// Sequence buffers reused across blocks.
function makeSeq(capacity) {
  return {
    isMatch: new Uint8Array(capacity),
    lit: new Uint16Array(capacity),
    mlen: new Uint16Array(capacity),
    mdist: new Uint16Array(capacity),
    count: 0,
  };
}

function reconstruct(data, start, end, bestDist, choice, seq) {
  let i = start, k = 0;
  while (i < end) {
    const ch = choice[i - start];
    if (ch === 0) { seq.isMatch[k] = 0; seq.lit[k] = data[i]; i++; }
    else { seq.isMatch[k] = 1; seq.mlen[k] = ch; seq.mdist[k] = bestDist[i]; i += ch; }
    k++;
  }
  seq.count = k;
}

function countFreq(seq, freqLit, freqDist) {
  freqLit.fill(0);
  freqDist.fill(0);
  for (let k = 0; k < seq.count; k++) {
    if (seq.isMatch[k] === 0) freqLit[seq.lit[k]]++;
    else {
      freqLit[257 + LEN_SYM[seq.mlen[k]]]++;
      freqDist[DIST_SYM[seq.mdist[k]]]++;
    }
  }
  freqLit[256]++; // end of block
}

const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

// Plan the dynamic block header for a sequence: the code-length RLE, its Huffman code and the header's bit cost.
function planDynamic(seq, litLen, distLen) {
  let hlit = 257;
  for (let i = 286; i >= 257; i--) if (litLen[i] > 0) { hlit = i + 1; break; }
  let hdist = 1;
  for (let i = 29; i >= 0; i--) if (distLen[i] > 0) { hdist = i + 1; break; }
  const lens = new Uint8Array(hlit + hdist);
  lens.set(litLen.subarray(0, hlit), 0);
  lens.set(distLen.subarray(0, hdist), hlit);
  // RLE-encode the lengths with symbols 16/17/18.
  const clSym = [];
  const clExtra = [];
  const clExtraBits = [];
  let i = 0;
  while (i < lens.length) {
    const v = lens[i];
    let run = 1;
    while (i + run < lens.length && lens[i + run] === v) run++;
    if (v === 0) {
      let r = run;
      while (r >= 11) { const take = Math.min(r, 138); clSym.push(18); clExtra.push(take - 11); clExtraBits.push(7); r -= take; }
      if (r >= 3) { clSym.push(17); clExtra.push(r - 3); clExtraBits.push(3); r = 0; }
      while (r > 0) { clSym.push(0); clExtra.push(0); clExtraBits.push(0); r--; }
    } else {
      clSym.push(v); clExtra.push(0); clExtraBits.push(0);
      let r = run - 1;
      while (r >= 3) { const take = Math.min(r, 6); clSym.push(16); clExtra.push(take - 3); clExtraBits.push(2); r -= take; }
      while (r > 0) { clSym.push(v); clExtra.push(0); clExtraBits.push(0); r--; }
    }
    i += run;
  }
  const clFreq = new Uint32Array(19);
  for (const s of clSym) clFreq[s]++;
  // Ensure at least two code-length symbols so the code is well-formed.
  let distinct = 0;
  for (let s = 0; s < 19; s++) if (clFreq[s] > 0) distinct++;
  if (distinct < 2) { for (let s = 0; s < 19; s++) if (clFreq[s] === 0) { clFreq[s] = 1; break; } }
  const clLen = buildLengths(clFreq, 7);
  let hclen = 4;
  for (let j = 18; j >= 4; j--) if (clLen[CL_ORDER[j]] > 0) { hclen = j + 1; break; }
  let headerBits = 3 + 5 + 5 + 4 + 3 * hclen;
  for (let k = 0; k < clSym.length; k++) headerBits += clLen[clSym[k]] + clExtraBits[k];
  return { hlit, hdist, hclen, clLen, clSym, clExtra, clExtraBits, headerBits };
}

// Encode one block with dynamic Huffman codes into bw.
function encodeDynamic(bw, isLast, seq, litLen, distLen, plan) {
  const litCode = canonicalCodes(litLen);
  const distCode = canonicalCodes(distLen);
  const clCode = canonicalCodes(plan.clLen);
  bw.writeBits(isLast ? 1 : 0, 1);
  bw.writeBits(2, 2); // dynamic
  bw.writeBits(plan.hlit - 257, 5);
  bw.writeBits(plan.hdist - 1, 5);
  bw.writeBits(plan.hclen - 4, 4);
  for (let j = 0; j < plan.hclen; j++) bw.writeBits(plan.clLen[CL_ORDER[j]], 3);
  for (let k = 0; k < plan.clSym.length; k++) {
    bw.writeBits(clCode.rev[plan.clSym[k]], plan.clLen[plan.clSym[k]]);
    if (plan.clExtraBits[k] > 0) bw.writeBits(plan.clExtra[k], plan.clExtraBits[k]);
  }
  for (let k = 0; k < seq.count; k++) {
    if (seq.isMatch[k] === 0) {
      const s = seq.lit[k];
      bw.writeBits(litCode.rev[s], litLen[s]);
    } else {
      const li = LEN_SYM[seq.mlen[k]];
      bw.writeBits(litCode.rev[257 + li], litLen[257 + li]);
      bw.writeBits(seq.mlen[k] - LEN_BASE[li], LEN_EXTRA[li]);
      const di = DIST_SYM[seq.mdist[k]];
      bw.writeBits(distCode.rev[di], distLen[di]);
      bw.writeBits(seq.mdist[k] - DIST_BASE[di], DIST_EXTRA[di]);
    }
  }
  bw.writeBits(litCode.rev[256], litLen[256]);
}

// Encode one block with fixed Huffman codes into bw.
function encodeFixed(bw, isLast, seq) {
  const litCode = canonicalCodes(FIXED_LIT_LEN);
  const distCode = canonicalCodes(FIXED_DIST_LEN);
  bw.writeBits(isLast ? 1 : 0, 1);
  bw.writeBits(1, 2); // fixed
  for (let k = 0; k < seq.count; k++) {
    if (seq.isMatch[k] === 0) {
      const s = seq.lit[k];
      bw.writeBits(litCode.rev[s], FIXED_LIT_LEN[s]);
    } else {
      const li = LEN_SYM[seq.mlen[k]];
      bw.writeBits(litCode.rev[257 + li], FIXED_LIT_LEN[257 + li]);
      bw.writeBits(seq.mlen[k] - LEN_BASE[li], LEN_EXTRA[li]);
      const di = DIST_SYM[seq.mdist[k]];
      bw.writeBits(distCode.rev[di], 5);
      bw.writeBits(seq.mdist[k] - DIST_BASE[di], DIST_EXTRA[di]);
    }
  }
  bw.writeBits(litCode.rev[256], FIXED_LIT_LEN[256]);
}

// Cost (in bits) of a sequence under given code lengths, without the block header.
function seqBits(seq, litLen, distLen) {
  let bits = litLen[256];
  for (let k = 0; k < seq.count; k++) {
    if (seq.isMatch[k] === 0) bits += litLen[seq.lit[k]];
    else bits += litLen[257 + LEN_SYM[seq.mlen[k]]] + LEN_EXTRA[LEN_SYM[seq.mlen[k]]] + distLen[DIST_SYM[seq.mdist[k]]] + DIST_EXTRA[DIST_SYM[seq.mdist[k]]];
  }
  return bits;
}

function deflateOptimal(data) {
  const N = data.length;
  if (N === 0) return null;
  const { bestLen, bestDist } = findMatches(data);
  const out = new BitWriter(N + 4096);
  out.writeBits(0x78, 8);
  out.writeBits(0xda, 8);
  const cost = new Float64Array(BLOCK + 1);
  const choice = new Uint16Array(BLOCK);
  const seq = makeSeq(BLOCK + 2);
  const freqLit = new Uint32Array(286);
  const freqDist = new Uint32Array(30);
  const lenCostL = new Float64Array(259);
  const distCostD = new Float64Array(32769);
  const nBlocks = Math.ceil(N / BLOCK);
  for (let b = 0; b < nBlocks; b++) {
    const start = b * BLOCK;
    const end = Math.min(N, start + BLOCK);
    const isLast = b === nBlocks - 1;
    // Iteration 1: parse with fixed-Huffman costs (symbol bits plus the extra bits each match carries).
    for (let l = 3; l <= 258; l++) lenCostL[l] = FIXED_LIT_LEN[257 + LEN_SYM[l]] + LEN_EXTRA[LEN_SYM[l]];
    for (let d = 1; d <= 32768; d++) distCostD[d] = 5 + DIST_EXTRA[DIST_SYM[d]];
    // A symbol the current tree does not hold is not free: charge it its fixed-Huffman cost, so the
    // parse never spreads the tree thin over lengths it only takes because they looked costless.
    parseBlock(data, start, end, bestLen, bestDist, FIXED_LIT_LEN, FIXED_DIST_LEN, lenCostL, distCostD, cost, choice);
    reconstruct(data, start, end, bestDist, choice, seq);
    countFreq(seq, freqLit, freqDist);
    let litLen = ensureTwo(freqLit, 286);
    let distLen = ensureOne(freqDist, 30);
    litLen = buildLengths(freqLit, 15);
    distLen = buildLengths(freqDist, 15);
    // Iteration 2: parse with the dynamic costs, rebuild lengths once more. A symbol the tree does
    // not hold is charged its fixed-Huffman cost, never zero, so the parse cannot take a length
    // only because it looked free and then pay for it in a long code. That floor covers literals
    // too: a byte absent from the first parse (often the commonest one, covered by matches there)
    // must not read as a free literal, or the parse drowns in them.
    for (let l = 3; l <= 258; l++) {
      const s = 257 + LEN_SYM[l];
      lenCostL[l] = (litLen[s] > 0 ? litLen[s] : FIXED_LIT_LEN[s]) + LEN_EXTRA[LEN_SYM[l]];
    }
    for (let d = 1; d <= 32768; d++) {
      const s = DIST_SYM[d];
      distCostD[d] = (distLen[s] > 0 ? distLen[s] : FIXED_DIST_LEN[s]) + DIST_EXTRA[s];
    }
    const litLenCost = new Uint8Array(288);
    for (let i = 0; i < 288; i++) litLenCost[i] = litLen[i] > 0 ? litLen[i] : FIXED_LIT_LEN[i];
    parseBlock(data, start, end, bestLen, bestDist, litLenCost, distLen, lenCostL, distCostD, cost, choice);
    reconstruct(data, start, end, bestDist, choice, seq);
    countFreq(seq, freqLit, freqDist);
    ensureTwo(freqLit, 286);
    ensureOne(freqDist, 30);
    litLen = buildLengths(freqLit, 15);
    distLen = buildLengths(freqDist, 15);
    // Emit the smaller of the dynamic and fixed encodings of this block's sequence.
    const plan = planDynamic(seq, litLen, distLen);
    const dynBits = plan.headerBits + seqBits(seq, litLen, distLen);
    const fixBits = 3 + seqBits(seq, FIXED_LIT_LEN, FIXED_DIST_LEN);
    if (dynBits <= fixBits) encodeDynamic(out, isLast, seq, litLen, distLen, plan);
    else encodeFixed(out, isLast, seq);
  }
  const tail = out.finish();
  const result = new Uint8Array(tail.length + 4);
  result.set(tail, 0);
  const ad = adler32(data);
  result[tail.length] = (ad >>> 24) & 0xff;
  result[tail.length + 1] = (ad >>> 16) & 0xff;
  result[tail.length + 2] = (ad >>> 8) & 0xff;
  result[tail.length + 3] = ad & 0xff;
  // Sanity: it must inflate back to exactly the input.
  try {
    const back = inflateSync(result);
    if (back.length !== N || !back.equals(Buffer.from(data))) return null;
  } catch {
    return null;
  }
  return result;
}

// Guarantee at least two nonzero lit/len frequencies (a one-symbol code is not emitted safely).
function ensureTwo(freq, n) {
  let count = 0;
  for (let i = 0; i < n; i++) if (freq[i] > 0) count++;
  if (count < 2) {
    for (let i = 0; i < n; i++) {
      if (freq[i] === 0 && i !== 256) { freq[i] = 1; break; }
    }
  }
  return freq;
}

function ensureOne(freq, n) {
  let any = false;
  for (let i = 0; i < n; i++) if (freq[i] > 0) { any = true; break; }
  if (!any) freq[0] = 1;
  return freq;
}

// Brute-force filter search over precomputed filtered rows: identical weighing to
// filterImageBrute (same trial bytes, same dictionary, same deflate calls), but the
// filtered rows are read from the fused buffers instead of recomputed per row.
function filterImageBruteFused(fixed, samples, width, height, bpp) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trial = new Uint8Array(stride + 1);
  const bestBuf = new Uint8Array(stride + 1);
  for (let y = 0; y < height; y++) {
    const at = y * (stride + 1);
    const context = raw.subarray(Math.max(0, at - 32768), at);
    let bestType = 0;
    let bestLen = Infinity;
    for (let t = 0; t < 5; t++) {
      trial[0] = t;
      trial.set(fixed[t].subarray(at + 1, at + 1 + stride), 1);
      const opts = context.length === 0
        ? { level: 4, memLevel: 9 }
        : { level: 4, memLevel: 9, dictionary: context };
      const len = deflateSync(trial, opts).length;
      if (len < bestLen) { bestLen = len; bestType = t; bestBuf.set(trial); }
    }
    raw[at] = bestType;
    raw.set(bestBuf.subarray(1), at + 1);
  }
  return raw;
}

// ---------- Encoding one image ----------
function encode(rgba, width, height) {
  let best = null;
  const forms = formsOf(rgba);
  // Pass 1: the cheap filter choices (fixed and minsum) for every form, by level-1 probe.
  // Each form is filtered once into all variants; the choices just read those buffers.
  const cheapBest = [];
  const fused = [];
  for (const form of forms) {
    const overhead = (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);
    const all = filterAll(form.samples, width, height, form.bpp);
    fused.push(all);
    const cands = form.colourType === 3 ? [all.fixed[0], all.minsum] : [...all.fixed, all.minsum];
    let formBest = Infinity;
    for (const raw of cands) {
      const probe = deflateSync(raw, { level: 1, memLevel: 9 });
      const bytes = probe.length + overhead;
      if (bytes < formBest) formBest = bytes;
      if (best === null || bytes < best.bytes) best = { form, raw, bytes };
    }
    cheapBest.push(formBest);
  }
  // Pass 2: the brute-force filter search only for forms that can plausibly win — those whose
  // cheap best is within 2% of the best cheap form. The brute gain is a few percent at most,
  // so a form further behind cannot overtake; this skips most of the brute work.
  const bestCheap = Math.min(...cheapBest);
  for (let fi = 0; fi < forms.length; fi++) {
    if (cheapBest[fi] > bestCheap * 1.02) continue;
    const form = forms[fi];
    const overhead = (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);
    const raw = filterImageBruteFused(fused[fi].fixed, form.samples, width, height, form.bpp);
    const probe = deflateSync(raw, { level: 1, memLevel: 9 });
    const bytes = probe.length + overhead;
    if (bytes < best.bytes) best = { form, raw, bytes };
  }
  // The optimal-parse deflate usually beats zlib level 9; when it does not (or its own
  // round-trip check fails) the zlib stream is used instead, so this never loses to level 9.
  const comp9 = deflateSync(best.raw, { level: 9, memLevel: 9 });
  const compOpt = deflateOptimal(best.raw);
  const comp = compOpt !== null && compOpt.length < comp9.length ? compOpt : comp9;
  const chunks = [chunkBytes('IHDR', ihdr(width, height, best.form.colourType))];
  if (best.form.plte !== null) chunks.push(chunkBytes('PLTE', best.form.plte));
  if (best.form.trns !== null) chunks.push(chunkBytes('tRNS', best.form.trns));
  chunks.push(chunkBytes('IDAT', new Uint8Array(comp.buffer, comp.byteOffset, comp.length)));
  chunks.push(chunkBytes('IEND', new Uint8Array(0)));
  return pngOf(chunks);
}

// ---------- Main ----------
for (const id of readdirSync(INPUT).sort()) {
  const image = decodePng(new Uint8Array(readFileSync(join(INPUT, id, 'image.png'))));
  mkdirSync(join(OUTPUT, id), { recursive: true });
  writeFileSync(join(OUTPUT, id, 'image.png'), encode(image.rgba, image.width, image.height));
}
