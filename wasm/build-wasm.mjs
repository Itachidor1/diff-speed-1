// Builds the diff WASM module: a dependency-free WebAssembly module holding
// the exact Myers forward search of makefun-diff 1.0.0 (same tie-breaks,
// same edge rules), over integer line ids.
//
// The module exports:
//   memory  - linear memory; the caller copies the two id arrays in and
//             reads the V trace back out of it.
//   myers(a, b, n, m, trace) -> d
//     a, b: byte offsets of the old/new id arrays (int32 each) in memory.
//     n, m: their lengths.
//     trace: byte offset of the trace area. Row d starts at
//            trace + d*d*4 and holds 2d+1 int32s: at index k+d, the post-snake
//            x of the furthest-reaching d-edit path on diagonal k, or -1
//            when no such path exists. Returns the first d whose path reaches
//            both ends, -1 if the search cannot finish, -2 if d would pass
//            20000 (the caller falls back to the JS search then).
//     The function grows memory itself when the trace outgrows it.
//
// No external tools: this file is a tiny WASM binary emitter (LEB128,
// sections, a named-label assembler for the structured control flow) and
// the myers function written against it.
//
// Two uses: solve.js imports buildWasmBytes() and assembles the module at
// load time (so the entry ships no binary file — everything it runs is
// source text), and running this file directly writes diff.wasm next to
// solve.js for inspection: node wasm/build-wasm.mjs
import { writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

// --- named-label assembler: instructions are [op, ...args]; control flow
// uses label names, resolved to depths in a final pass.
const OPS = {
  unreachable: 0x00,
  nop: 0x01,
  block: 0x02,
  loop: 0x03,
  if: 0x04,
  else: 0x05,
  end: 0x0b,
  br: 0x0c,
  br_if: 0x0d,
  return: 0x0f,
  drop: 0x1a,
  'local.get': 0x20,
  'local.set': 0x21,
  'i32.load': 0x28,
  'i32.store': 0x36,
  'memory.size': 0x3f,
  'memory.grow': 0x40,
  'select': 0x1b,
  'i32.const': 0x41,
  'i32.eqz': 0x45,
  'i32.eq': 0x46,
  'i32.ne': 0x47,
  'i32.lt_s': 0x48,
  'i32.gt_s': 0x4a,
  'i32.le_s': 0x4c,
  'i32.ge_s': 0x4e,
  'i32.and': 0x71,
  'i32.or': 0x72,
  'i32.add': 0x6a,
  'i32.sub': 0x6b,
  'i32.mul': 0x6c,
  'i32.shl': 0x74,
  'i32.shr_u': 0x76,
};
function assemble(instrs) {
  const code = [];
  const labels = [];
  const w8 = (b) => code.push(b & 0xff);
  const wu32 = (v) => {
    do {
      let b = v & 0x7f;
      v >>>= 7;
      if (v) b |= 0x80;
      w8(b);
    } while (v);
  };
  const ws32 = (v) => {
    for (;;) {
      let b = v & 0x7f;
      v >>= 7;
      if ((v === 0 && (b & 0x40) === 0) || (v === -1 && (b & 0x40) !== 0)) {
        w8(b);
        return;
      }
      w8(b | 0x80);
    }
  };
  for (const ins of instrs) {
    const [op, ...args] = ins;
    if (op === 'block' || op === 'loop' || op === 'if') {
      w8(OPS[op]);
      w8(0x40); // void block type
      labels.push(args[0]);
      continue;
    }
    if (op === 'else' || op === 'end') {
      w8(OPS[op]);
      if (op === 'end') labels.pop();
      continue;
    }
    if (op === 'br' || op === 'br_if') {
      w8(OPS[op]);
      const depth = labels.length - 1 - labels.lastIndexOf(args[0]);
      if (depth < 0) throw new Error(`unknown label ${args[0]}`);
      wu32(depth);
      continue;
    }
    w8(OPS[op]);
    if (op === 'i32.const') ws32(args[0]);
    else if (op === 'local.get' || op === 'local.set') wu32(args[0]);
    else if (op === 'i32.load' || op === 'i32.store') {
      wu32(2); // align 4
      wu32(0); // offset 0
    } else if (op === 'memory.size' || op === 'memory.grow') w8(0);
  }
  return code;
}

// Locals: params a=0 b=1 n=2 m=3 trace=4; locals d=5 k=6 x=7 y=8
// downX=9 rightX=10 row=11 prev=12 idx=13 s=14 canR=15 canA=16 need=17
// twoDm1=18 twoD=19.
const A = 0;
const B = 1;
const N = 2;
const M = 3;
const TRACE = 4;
const D = 5;
const K = 6;
const X = 7;
const Y = 8;
const DOWNX = 9;
const RIGHTX = 10;
const ROW = 11;
const PREV = 12;
const IDX = 13;
const S = 14;
const CANR = 15;
const CANA = 16;
const NEED = 17;
const TWODM1 = 18;
const TWOD = 19;

// Build the instruction list with plain helpers.
function buildMyers() {
  const I = [];
  const push = (...ins) => I.push(...ins);
  const c = (n) => ['i32.const', n];
  const get = (i) => ['local.get', i];
  const set = (i) => ['local.set', i];
  const ld = (base, idx) => [
    get(base),
    get(idx),
    c(2),
    ['i32.shl'],
    ['i32.add'],
    ['i32.load'],
  ];
  const st = (base, idx, val) => [
    get(base),
    get(idx),
    c(2),
    ['i32.shl'],
    ['i32.add'],
    ...val,
    ['i32.store'],
  ];
  // Snake from (X, Y). Labels suffixed so the two copies do not collide.
  const snake = (sfx) => {
    push(['block', `sd${sfx}`]);
    push(['loop', `sn${sfx}`]);
    push(get(X), get(N), ['i32.ge_s'], ['br_if', `sd${sfx}`]);
    push(get(Y), get(M), ['i32.ge_s'], ['br_if', `sd${sfx}`]);
    push(...ld(A, X), ...ld(B, Y), ['i32.ne'], ['br_if', `sd${sfx}`]);
    push(get(X), c(1), ['i32.add'], set(X));
    push(get(Y), c(1), ['i32.add'], set(Y));
    push(['br', `sn${sfx}`]);
    push(['end']);
    push(['end']);
  };

  // ---- d = 0: snake from (0, 0), store row 0, return 0 if done.
  push(c(0), set(X), c(0), set(Y));
  snake('0');
  push(get(TRACE), get(X), ['i32.store']);
  push(get(X), get(N), ['i32.ge_s'], get(Y), get(M), ['i32.ge_s'], ['i32.and']);
  push(['if', 'done0'], c(0), ['return'], ['end']);
  push(c(1), set(D));

  // ---- outer loop over d.
  push(['block', 'outer_done']);
  push(['loop', 'outer']);
  // Cap d: past 20000 the trace no longer fits an i32 offset; bail to JS.
  push(get(D), c(20000), ['i32.gt_s']);
  push(['if', 'cap'], c(-2), ['return'], ['end']);
  // Grow memory so the trace holds row d: need = trace + (d+1)^2 * 4.
  push(get(D), c(1), ['i32.add']);
  push(get(D), c(1), ['i32.add'], ['i32.mul'], c(2), ['i32.shl']);
  push(get(TRACE), ['i32.add'], set(NEED));
  push(get(NEED), ['memory.size'], c(16), ['i32.shl'], ['i32.gt_s']);
  push(['if', 'grow']);
  push(get(NEED), ['memory.size'], c(16), ['i32.shl'], ['i32.sub'], c(65535), ['i32.add'], c(16), ['i32.shr_u']);
  push(['memory.grow'], ['drop']);
  push(['end']);
  // row = trace + d*d*4 ; prev = trace + (d-1)*(d-1)*4 ; k = -d.
  push(get(TRACE), get(D), get(D), ['i32.mul'], c(2), ['i32.shl'], ['i32.add'], set(ROW));
  push(get(TRACE), get(D), c(1), ['i32.sub'], get(D), c(1), ['i32.sub'], ['i32.mul'], c(2), ['i32.shl'], ['i32.add'], set(PREV));
  // TWODM1 = 2d-1, the previous row's length; TWOD = 2d. The two candidates
  // for diagonal k come from that row: downX = prev[idx-2], rightX =
  // prev[idx] (idx = k+d). Consecutive iterations share one of them (this
  // row's rightX is the next row's downX), so the values are carried in
  // locals and only one load per iteration fetches the next rightX. The
  // deletion choice is a branchless select; only the snake and the
  // termination test still branch (both almost always not taken).
  push(get(D), c(1), ['i32.shl'], c(1), ['i32.sub'], set(TWODM1));
  push(get(D), c(1), ['i32.shl'], set(TWOD));
  push(c(-1), set(DOWNX));
  push(c(0), set(S));
  push(...ld(PREV, S), set(RIGHTX));
  push(c(0), get(D), ['i32.sub'], set(K));
  push(c(0), set(IDX));
  // ---- inner loop over k.
  push(['block', 'inner_done']);
  push(['loop', 'inner']);
  // canRemove = downX >= 0 && downX < n ; canAdd = rightX >= 0 && rightX-k-1 < m.
  push(get(DOWNX), c(0), ['i32.ge_s'], get(DOWNX), get(N), ['i32.lt_s'], ['i32.and'], set(CANR));
  push(get(RIGHTX), c(0), ['i32.ge_s'], get(RIGHTX), get(K), ['i32.sub'], c(1), ['i32.sub'], get(M), ['i32.lt_s'], ['i32.and'], set(CANA));
  push(get(CANR), get(CANA), ['i32.or']);
  push(['if', 'hasCand']);
  // x = canR && (!canA || downX+1 >= rightX) ? downX+1 : rightX (select:
  // [val1, val2, cond] -> val1 when cond, else val2).
  push(get(DOWNX), c(1), ['i32.add']);
  push(get(RIGHTX));
  push(get(CANR), get(CANA), ['i32.eqz'], get(DOWNX), c(1), ['i32.add'], get(RIGHTX), ['i32.ge_s'], ['i32.or'], ['i32.and']);
  push(['select'], set(X));
  push(get(X), get(K), ['i32.sub'], set(Y));
  snake('1');
  push(...st(ROW, IDX, [get(X)]));
  push(get(X), get(N), ['i32.ge_s']);
  push(['if', 'maybeReached']);
  push(get(Y), get(M), ['i32.ge_s']);
  push(['if', 'reached'], get(D), ['return'], ['end']);
  push(['end']);
  push(['else']);
  push(...st(ROW, IDX, [c(-1)]));
  push(['end']);
  // Carry the candidates: the next downX is this rightX; the next rightX
  // is prev[idx+2] when idx+2 < 2d-1, else -1 (branchless: load from
  // index 0 when invalid, then select the value).
  push(get(RIGHTX), set(DOWNX));
  push(get(IDX), c(2), ['i32.add']);
  push(c(0));
  push(get(IDX), c(2), ['i32.add'], get(TWODM1), ['i32.lt_s']);
  push(['select'], set(S));
  push(...ld(PREV, S));
  push(c(-1));
  push(get(IDX), c(2), ['i32.add'], get(TWODM1), ['i32.lt_s']);
  push(['select'], set(RIGHTX));
  push(get(K), c(2), ['i32.add'], set(K));
  push(get(IDX), c(2), ['i32.add'], set(IDX));
  push(get(IDX), get(TWOD), ['i32.le_s'], ['br_if', 'inner']);
  push(['end']);
  push(['end']);
  push(get(D), c(1), ['i32.add'], set(D));
  push(['br', 'outer']);
  push(['end']);
  push(['end']);
  push(['unreachable']);
  return I;
}

const funcBody = (() => {
  const instrs = buildMyers();
  const code = assemble(instrs);
  const body = [];
  const u32b = (v) => {
    do {
      let b = v & 0x7f;
      v >>>= 7;
      if (v) b |= 0x80;
      body.push(b);
    } while (v);
  };
  // locals: one run of 15 i32 locals (d..twoD).
  u32b(1);
  u32b(15);
  body.push(0x7f);
  body.push(...code);
  body.push(0x0b); // end
  return body;
})();

/** Assemble the module bytes (validated). Pure: the same bytes every call. */
export function buildWasmBytes() {
  const out = [];
  const u8 = (b) => out.push(b & 0xff);
  const u32 = (v) => {
    do {
      let b = v & 0x7f;
      v >>>= 7;
      if (v) b |= 0x80;
      u8(b);
    } while (v);
  };
  const bytes = (arr) => arr.forEach(u8);
  const section = (id, body) => {
    u8(id);
    u32(body.length);
    bytes(body);
  };
  out.push(0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00);
  // type section: 1 type: (i32 x5) -> i32.
  {
    const tb = [];
    const tu32 = (v) => {
      do {
        let t = v & 0x7f;
        v >>>= 7;
        if (v) t |= 0x80;
        tb.push(t);
      } while (v);
    };
    tu32(1);
    tb.push(0x60, 5, 0x7f, 0x7f, 0x7f, 0x7f, 0x7f, 1, 0x7f);
    section(1, tb);
  }
  // function section: 1 function of type 0.
  section(3, [1, 0]);
  // memory section: 1 memory, min 16 pages, max 16384 pages.
  {
    const mb = [1, 0x01];
    const tu32 = (v) => {
      do {
        let t = v & 0x7f;
        v >>>= 7;
        if (v) t |= 0x80;
        mb.push(t);
      } while (v);
    };
    tu32(16);
    tu32(16384);
    section(5, mb);
  }
  // export section: memory "memory", func "myers".
  {
    const eb = [];
    const tu32 = (v) => {
      do {
        let t = v & 0x7f;
        v >>>= 7;
        if (v) t |= 0x80;
        eb.push(t);
      } while (v);
    };
    const name = (s) => {
      tu32(s.length);
      for (const ch of s) eb.push(ch.charCodeAt(0));
    };
    tu32(2);
    name('memory');
    eb.push(0x02, 0);
    name('myers');
    eb.push(0x00, 0);
    section(7, eb);
  }
  // code section: 1 function body.
  {
    const cb = [];
    const tu32 = (v) => {
      do {
        let t = v & 0x7f;
        v >>>= 7;
        if (v) t |= 0x80;
        cb.push(t);
      } while (v);
    };
    tu32(1);
    tu32(funcBody.length);
    cb.push(...funcBody);
    section(10, cb);
  }
  const wasm = new Uint8Array(out);
  if (!WebAssembly.validate(wasm)) throw new Error('generated wasm does not validate');
  return wasm;
}

// Run directly: write diff.wasm next to solve.js for inspection.
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const dir = dirname(fileURLToPath(import.meta.url));
  const wasm = buildWasmBytes();
  writeFileSync(join(dir, '..', 'diff.wasm'), wasm);
  console.log(`wrote diff.wasm (${wasm.length} bytes), validates OK`);
}
