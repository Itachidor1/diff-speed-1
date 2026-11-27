// Fast drop-in for makefun-diff 1.0.0.
//
// Same answer, bit for bit: lines split after every "\n" only, common prefix
// then common suffix, then Myers greedy search keeping the furthest-reaching
// path per diagonal, deletion preferred over insertion on ties, never past
// either text's end, no edge-diagonal pruning, every run of equal lines
// followed; first path to reach both ends wins. Patch format identical.
//
// Speed comes from (a) interning every line to a small integer id, so the
// search compares ints, not strings, and (b) a typed-array Myers that keeps
// the whole V trace (one Int32Array per d, post-snake x per diagonal, -1
// when a diagonal holds no path) and backtracks it, instead of the
// reference's per-step path objects. The backtrack re-derives each step's
// deletion/insertion choice from the stored d-1 row with the reference's
// own rule (deletion when its x reaches at least as far), and recovers each
// snake exactly as (post-snake x) - (post-edit x), so the recovered script
// is the reference's script, not merely a shortest one.

import { buildWasmBytes } from './wasm/build-wasm.mjs';

// --- WebAssembly Myers core, assembled at load time from
// wasm/build-wasm.mjs (so the entry ships no binary file — everything it
// runs is source text). Same search, same tie-breaks, same edge rules as
// myersForward below, but the ~D^2/2 diagonal loop runs as native code.
// Anything unexpected (a negative return) falls back to the JS search.
let wasm = null;
try {
  const instance = new WebAssembly.Instance(new WebAssembly.Module(buildWasmBytes()), {});
  wasm = instance.exports;
  // Reserve 256 MiB up front so the trace never grows mid-run (pages are
  // committed lazily on first touch; the trace itself grows the memory
  // further if a case ever needs more).
  const wantPages = 4096;
  const havePages = wasm.memory.buffer.byteLength / 65536;
  if (havePages < wantPages) wasm.memory.grow(wantPages - havePages);
} catch {
  wasm = null;
}

const KEEP = 0;
const DELETE = 1;
const INSERT = 2;

/** Shared line-intern table (see run). */
const SHARED_IDS = new Map();

/**
 * Split a text into its lines and intern them to integer ids.
 *
 * Lines are the split pieces of the text: pieces before the last are lines
 * with a "\n", and the last piece is a bare line when non-empty. No line
 * string is ever built: a non-last line's id key is its piece, a bare
 * line's is piece + "\n" (no non-last key can contain "\n", so the two
 * namespaces never collide, and "foo\n" vs bare "foo" stay distinct ids,
 * as the spec requires). The patch writer rebuilds each line's "\n" from
 * lastBare instead.
 */
function tokenize(text, ids) {
  const parts = text.split('\n');
  const last = parts.length - 1;
  const out = new Int32Array(parts.length);
  let count = 0;
  for (let i = 0; i < last; i++) {
    const part = parts[i];
    let id = ids.get(part);
    if (id === undefined) {
      id = ids.size;
      ids.set(part, id);
    }
    out[count++] = id;
  }
  const tail = parts[last];
  let lastBare = false;
  if (tail !== '') {
    lastBare = true;
    const key = tail + '\n';
    let id = ids.get(key);
    if (id === undefined) {
      id = ids.size;
      ids.set(key, id);
    }
    out[count++] = id;
  }
  return { parts, count, lastBare, ids: out.subarray(0, count) };
}

/**
 * Myers forward search on the integer id arrays a (old) and b (new).
 * Returns { rows, d }: rows[d] is an Int32Array of length 2d+1 holding, at
 * index k+d, the post-snake x of the furthest-reaching d-edit path on
 * diagonal k, or -1 when no such path exists; d is the first edit count
 * whose path reaches both ends.
 */
function myersForward(a, b) {
  const n = a.length;
  const m = b.length;
  const rows = [];
  // d = 0: the snake from (0, 0).
  let x = 0;
  let y = 0;
  while (x < n && y < m && a[x] === b[y]) {
    x++;
    y++;
  }
  const r0 = new Int32Array(1);
  r0[0] = x;
  rows.push(r0);
  if (x >= n && y >= m) return { rows, d: 0 };
  for (let d = 1; d <= n + m; d++) {
    const row = new Int32Array(2 * d + 1);
    row.fill(-1);
    const prev = rows[d - 1];
    const plen = prev.length;
    for (let k = -d; k <= d; k += 2) {
      const idx = k + d;
      let downX = -1;
      let rightX = -1;
      const di = k + d - 2;
      if (di >= 0 && di < plen) {
        const s = prev[di];
        if (s >= 0) downX = s;
      }
      const ri = k + d;
      if (ri >= 0 && ri < plen) {
        const s = prev[ri];
        if (s >= 0) rightX = s;
      }
      // A deletion needs an old line left on diagonal k-1; an insertion
      // needs a new line left on diagonal k+1 (the reference's own tests,
      // with oldPos = x-1: downX < n, rightX-k-1 < m).
      const canRemove = downX >= 0 && downX < n;
      const canAdd = rightX >= 0 && rightX - k - 1 < m;
      if (!canRemove && !canAdd) continue;
      // Deletion when it reaches at least as far into the old text.
      let xx;
      if (canRemove && (!canAdd || downX + 1 >= rightX)) xx = downX + 1;
      else xx = rightX;
      let yy = xx - k;
      while (xx < n && yy < m && a[xx] === b[yy]) {
        xx++;
        yy++;
      }
      row[idx] = xx;
      if (xx >= n && yy >= m) {
        rows.push(row);
        return { rows, d };
      }
    }
    rows.push(row);
  }
  throw new Error('myers: the search ended without reaching both ends');
}

/** Backtrack the trace into the reference's edit-script runs, in order. */
function myersRuns(a, b, rows, dFinal) {
  const n = a.length;
  const m = b.length;
  const rev = [];
  let x = n;
  let y = m;
  let k = n - m;
  let d = dFinal;
  while (d > 0) {
    const row = rows[d];
    const prev = rows[d - 1];
    const plen = prev.length;
    const xPost = row[k + d];
    let downX = -1;
    let rightX = -1;
    const di = k + d - 2;
    if (di >= 0 && di < plen) {
      const s = prev[di];
      if (s >= 0) downX = s;
    }
    const ri = k + d;
    if (ri >= 0 && ri < plen) {
      const s = prev[ri];
      if (s >= 0) rightX = s;
    }
    const canRemove = downX >= 0 && downX < n;
    const canAdd = rightX >= 0 && rightX - k - 1 < m;
    let x0;
    let isDel;
    if (canRemove && (!canAdd || downX + 1 >= rightX)) {
      x0 = downX + 1;
      isDel = true;
    } else {
      x0 = rightX;
      isDel = false;
    }
    const keep = xPost - x0;
    if (keep > 0) rev.push([KEEP, keep]);
    if (isDel) {
      rev.push([DELETE, 1]);
      x = downX;
      y = x - (k - 1);
      k = k - 1;
    } else {
      rev.push([INSERT, 1]);
      x = rightX;
      y = x - (k + 1);
      k = k + 1;
    }
    d--;
  }
  const xPost0 = rows[0][0];
  if (xPost0 > 0) rev.push([KEEP, xPost0]);
  const runs = [];
  for (let i = rev.length - 1; i >= 0; i--) {
    const kind = rev[i][0];
    const count = rev[i][1];
    const last = runs[runs.length - 1];
    if (last !== undefined && last.kind === kind) last.count += count;
    else runs.push({ kind, count });
  }
  return runs;
}

/** A line as the patch writes it: op, the line, a newline, "%" when it had none. */
function written(out, op, parts, i, lastBare, count) {
  if (!lastBare || i < count - 1) out.push(op, parts[i], '\n');
  else out.push(op, parts[i], '\n%\n');
}

/** makefun-diff 1.0.0's patch of input { old, new }, as one string. */
export function run(input) {
  // One intern table for the whole process: ids only need to be consistent
  // within a case, and a shared table also skips rebuilding (and rehashing)
  // it for every case.
  const ids = SHARED_IDS;
  const aTok = tokenize(input.old, ids);
  const bTok = tokenize(input.new, ids);
  const aIds = aTok.ids;
  const bIds = bTok.ids;
  const aParts = aTok.parts;
  const bParts = bTok.parts;
  const n = aIds.length;
  const m = bIds.length;

  // The common prefix, then the common suffix of what is left.
  let prefix = 0;
  while (prefix < n && prefix < m && aIds[prefix] === bIds[prefix]) prefix++;
  let suffix = 0;
  while (suffix < n - prefix && suffix < m - prefix && aIds[n - 1 - suffix] === bIds[m - 1 - suffix]) suffix++;

  const runs = [];
  if (prefix > 0) runs.push({ kind: KEEP, count: prefix });
  const aMid = aIds.subarray(prefix, n - suffix);
  const bMid = bIds.subarray(prefix, m - suffix);
  if (aMid.length > 0 || bMid.length > 0) {
    let done = false;
    if (wasm !== null) {
      // Layout in linear memory: a at 4096, b after it, trace after that.
      const aPtr = 4096;
      const bPtr = aPtr + (aMid.length + 16) * 4;
      const tracePtr = bPtr + (bMid.length + 16) * 4;
      const mem32 = new Int32Array(wasm.memory.buffer);
      mem32.set(aMid, aPtr / 4);
      mem32.set(bMid, bPtr / 4);
      const d = wasm.myers(aPtr, bPtr, aMid.length, bMid.length, tracePtr);
      if (d >= 0) {
        const buf = wasm.memory.buffer;
        const rows = [];
        for (let dd = 0; dd <= d; dd++) {
          rows.push(new Int32Array(buf, tracePtr + dd * dd * 4, 2 * dd + 1));
        }
        runs.push(...myersRuns(aMid, bMid, rows, d));
        done = true;
      }
    }
    if (!done) {
      const { rows, d } = myersForward(aMid, bMid);
      runs.push(...myersRuns(aMid, bMid, rows, d));
    }
  }
  if (suffix > 0) runs.push({ kind: KEEP, count: suffix });

  // The change runs: each a stretch of deletions and insertions between two kept lines.
  const changes = [];
  let o = 0;
  let p = 0;
  let deleted = 0;
  let inserted = 0;
  for (const r of runs) {
    if (r.kind === KEEP) {
      o += r.count;
      p += r.count;
      continue;
    }
    let c = changes[changes.length - 1];
    if (c === undefined || c.o + c.dels !== o || c.p + c.ins !== p) {
      c = { o, p, dels: 0, ins: 0 };
      changes.push(c);
    }
    if (r.kind === DELETE) {
      c.dels += r.count;
      o += r.count;
      deleted += r.count;
    } else {
      c.ins += r.count;
      p += r.count;
      inserted += r.count;
    }
  }

  // The hunks: change runs at most 2 * 3 kept lines apart share one.
  const hunks = [];
  for (const c of changes) {
    const h = hunks[hunks.length - 1];
    const prev = h !== undefined ? h[h.length - 1] : undefined;
    if (prev !== undefined && c.o - (prev.o + prev.dels) <= 6) h.push(c);
    else hunks.push([c]);
  }
  const out = [`makefun-diff/1 old=${n} new=${m} hunks=${hunks.length} deleted=${deleted} inserted=${inserted}\n`];
  for (const h of hunks) {
    const first = h[0];
    const last = h[h.length - 1];
    const oldStart = Math.max(0, first.o - 3);
    const newStart = first.p - (first.o - oldStart);
    const after = Math.min(3, n - (last.o + last.dels));
    const oldEnd = last.o + last.dels + after;
    const newEnd = last.p + last.ins + after;
    out.push(`@ ${oldStart + 1} ${oldEnd - oldStart} ${newStart + 1} ${newEnd - newStart}\n`);
    let at = oldStart;
    for (const c of h) {
      for (; at < c.o; at++) written(out, '=', aParts, at, aTok.lastBare, n);
      for (let i = 0; i < c.dels; i++) written(out, '-', aParts, c.o + i, aTok.lastBare, n);
      for (let i = 0; i < c.ins; i++) written(out, '+', bParts, c.p + i, bTok.lastBare, m);
      at = c.o + c.dels;
    }
    for (; at < oldEnd; at++) written(out, '=', aParts, at, aTok.lastBare, n);
  }
  return out.join('');
}
