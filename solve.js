// solve.js — a fast drop-in replacement for makefun-diff 1.0.0.
//
// run(input) returns exactly the patch makefun-diff 1.0.0 returns for
// input { old, new }, byte for byte: same line splitting (cut after every
// "\n", a trailing line without one is still a line), same edit script
// (common prefix, common suffix of the rest, then Myers's greedy search
// in which a deletion wins every tie and no edge diagonal is pruned),
// and the same patch text (header line, hunks with up to 3 kept lines of
// context, change runs listing deletions before insertions, "%" after a
// line that ends its text with no newline).
//
// Where the speed comes from: the reference search allocates a linked
// list node for every step of every diagonal. Here the two texts are
// interned to integer ids once (a Map from line text to id), the search
// runs on Int32Array diagonals with no allocation inside the loop, and
// the per-depth diagonals are kept as flat snapshots so the winning
// path can be walked back with the very same tie-break rule that built
// it. Nothing is cached between calls: each run() interns afresh.

const KEEP = 0;
const DEL = 1;
const INS = 2;

/**
 * Split a text into lines the way the format defines them: cut after
 * every "\n". Returns the line contents (without the "\n"), whether the
 * last line is bare (text does not end in "\n" but is not empty), and
 * the line count. The empty text has no lines.
 */
function splitLines(text) {
  if (text === '') return { parts: [], bare: false, count: 0 };
  const raw = text.split('\n');
  if (raw[raw.length - 1] === '') {
    raw.pop();
    return { parts: raw, bare: false, count: raw.length };
  }
  return { parts: raw, bare: true, count: raw.length };
}

/** The number of lines in a text, by the same cutting rule. */
function lineCount(text) {
  if (text === '') return 0;
  let n = 0;
  let i = -1;
  while ((i = text.indexOf('\n', i + 1)) !== -1) n++;
  return text.endsWith('\n') ? n : n + 1;
}

/**
 * Intern two texts' lines to integer ids. Lines that end in "\n" and a
 * bare final line with the same content are different lines, so they
 * intern through separate maps sharing one id counter.
 */
function intern(oldParts, oldBare, newParts, newBare) {
  const withNl = new Map();
  const noNl = new Map();
  let next = 0;
  const idWith = (s) => {
    let id = withNl.get(s);
    if (id === undefined) { id = next++; withNl.set(s, id); }
    return id;
  };
  const idBare = (s) => {
    let id = noNl.get(s);
    if (id === undefined) { id = next++; noNl.set(s, id); }
    return id;
  };
  const fill = (parts, bare) => {
    const ids = new Uint32Array(parts.length);
    const last = parts.length - 1;
    for (let i = 0; i < parts.length; i++) {
      ids[i] = bare && i === last ? idBare(parts[i]) : idWith(parts[i]);
    }
    return ids;
  };
  return { a: fill(oldParts, oldBare), b: fill(newParts, newBare) };
}

/**
 * The edit script of the trimmed middle: arrays A (old ids) and B (new
 * ids), lengths n and m, whose first lines differ and whose last lines
 * differ (the caller trimmed the common prefix and suffix). Returns a
 * flat Int8Array of KEEP/DEL/INS steps in order, of length n + m minus
 * the kept lines counted once — i.e. exactly the steps of the script.
 * The search is Myers's greedy algorithm with the reference's rules:
 * furthest into the old text wins, a deletion wins a tie, a move past
 * either end is no candidate, and no diagonal is pruned.
 */
function middleSteps(A, B, n, m) {
  if (n === 0) {
    const ops = new Int8Array(m).fill(INS);
    return ops;
  }
  if (m === 0) {
    const ops = new Int8Array(n).fill(DEL);
    return ops;
  }
  // trace[d] is the diagonal array after d edits: entry k + d holds the
  // furthest old-line count reached on diagonal k, or -1 when no path
  // of d edits reaches k (both candidate moves were impossible).
  const trace = [];
  let v0 = new Int32Array(1);
  {
    let x = 0;
    while (x < n && x < m && A[x] === B[x]) x++;
    v0[0] = x;
    trace.push(v0);
    if (x >= n && x >= m) return new Int8Array(0);
  }
  let D = -1;
  let prev = v0;
  for (let d = 1; d <= n + m && D < 0; d++) {
    const cur = new Int32Array(2 * d + 1).fill(-1);
    // Diagonal k = -d: only an insertion can reach it, from k + 1.
    {
      const px = prev[0];
      if (px >= 0 && px + d - 1 < m) {
        let x = px;
        let y = x + d;
        while (x < n && y < m && A[x] === B[y]) { x++; y++; }
        cur[0] = x;
        if (x >= n && y >= m) D = d;
      }
    }
    // Interior diagonals: idx is k + d in cur, so the deletion source
    // is prev[idx - 2] and the insertion source is prev[idx].
    if (D < 0) {
      for (let idx = 2, k = -d + 2; k <= d - 2; idx += 2, k += 2) {
        const pxDel = prev[idx - 2];
        const pxIns = prev[idx];
        const canDel = pxDel >= 0 && pxDel < n;
        const canIns = pxIns >= 0 && pxIns - k - 1 < m;
        if (!canDel && !canIns) continue;
        let x = canDel && (!canIns || pxDel + 1 >= pxIns) ? pxDel + 1 : pxIns;
        let y = x - k;
        while (x < n && y < m && A[x] === B[y]) { x++; y++; }
        cur[idx] = x;
        if (x >= n && y >= m) { D = d; break; }
      }
    }
    // Diagonal k = d: only a deletion can reach it, from k - 1.
    if (D < 0) {
      const px = prev[2 * d - 2];
      if (px >= 0 && px < n) {
        let x = px + 1;
        let y = x - d;
        while (x < n && y < m && A[x] === B[y]) { x++; y++; }
        cur[2 * d] = x;
        if (x >= n && y >= m) D = d;
      }
    }
    trace.push(cur);
    prev = cur;
  }
  if (D < 0) throw new Error('diff-speed: the search ended without reaching both ends');

  // Walk the winning path back, re-making at each depth the same
  // choice the forward pass made (it depends only on the previous
  // depth's diagonals, which the snapshots preserve).
  const ops = new Int8Array(n + m);
  let pos = ops.length;
  let x = n;
  let y = m;
  for (let d = D; d >= 1; d--) {
    const pv = trace[d - 1];
    const k = x - y;
    let canDel = false;
    let xDel = -2;
    if (k !== -d) {
      const px = pv[k + d - 2];
      if (px >= 0 && px < n) { canDel = true; xDel = px + 1; }
    }
    let canIns = false;
    let xIns = -2;
    if (k !== d) {
      const px = pv[k + d];
      if (px >= 0 && px - (k + 1) < m) { canIns = true; xIns = px; }
    }
    const byDel = canDel && (!canIns || xDel >= xIns);
    const prevX = byDel ? pv[k + d - 2] : pv[k + d];
    const prevY = prevX - (byDel ? k - 1 : k + 1);
    while (x > prevX && y > prevY) { ops[--pos] = KEEP; x--; y--; }
    if (x === prevX) { ops[--pos] = INS; y--; }
    else { ops[--pos] = DEL; x--; }
  }
  while (x > 0 && y > 0) { ops[--pos] = KEEP; x--; y--; }
  return ops.subarray(pos);
}

/**
 * makefun-diff's patch of input.old into input.new. The assembly below
 * follows the format exactly: change runs between kept lines (deletions
 * counted and printed before insertions), hunks carrying up to 3 kept
 * lines around each run and merging runs at most 6 kept lines apart.
 */
export function run(input) {
  if (input === null || typeof input !== 'object' || typeof input.old !== 'string' || typeof input.new !== 'string') {
    throw new TypeError('makefun-diff: the input is { old, new }, two strings');
  }
  const oldText = input.old;
  const newText = input.new;
  if (oldText === newText) {
    const n = lineCount(oldText);
    return `makefun-diff/1 old=${n} new=${n} hunks=0 deleted=0 inserted=0\n`;
  }
  const oldSplit = splitLines(oldText);
  const newSplit = splitLines(newText);
  const oldParts = oldSplit.parts;
  const newParts = newSplit.parts;
  const n = oldSplit.count;
  const m = newSplit.count;
  const { a, b } = intern(oldParts, oldSplit.bare, newParts, newSplit.bare);

  // The common prefix, then the common suffix of what is left.
  let prefix = 0;
  while (prefix < n && prefix < m && a[prefix] === b[prefix]) prefix++;
  let suffix = 0;
  while (suffix < n - prefix && suffix < m - prefix && a[n - 1 - suffix] === b[m - 1 - suffix]) suffix++;

  const midA = a.subarray(prefix, n - suffix);
  const midB = b.subarray(prefix, m - suffix);
  const steps = middleSteps(midA, midB, midA.length, midB.length);

  // Walk the whole script once (prefix keeps, middle steps, suffix
  // keeps), gathering the change runs: each a stretch of deletions and
  // insertions between two kept lines, at old line o and new line p.
  const changes = [];
  let o = 0;
  let p = 0;
  let deleted = 0;
  let inserted = 0;
  let cur = null;
  const feed = (kind) => {
    if (kind === KEEP) { o++; p++; cur = null; return; }
    if (cur === null) { cur = { o, p, dels: 0, ins: 0 }; changes.push(cur); }
    if (kind === DEL) { cur.dels++; o++; deleted++; }
    else { cur.ins++; p++; inserted++; }
  };
  o += prefix; p += prefix;
  for (let i = 0; i < steps.length; i++) feed(steps[i]);
  // (suffix keeps need no feeding: no change can follow them)

  // The hunks: change runs at most 6 kept lines apart share one.
  const hunks = [];
  for (const c of changes) {
    const h = hunks[hunks.length - 1];
    const prevC = h === undefined ? undefined : h[h.length - 1];
    if (prevC !== undefined && c.o - (prevC.o + prevC.dels) <= 6) h.push(c);
    else hunks.push([c]);
  }

  const out = [`makefun-diff/1 old=${n} new=${m} hunks=${hunks.length} deleted=${deleted} inserted=${inserted}\n`];
  const writeLine = (op, parts, idx, bare) => {
    const content = parts[idx];
    if (bare && idx === parts.length - 1) out.push(`${op}${content}\n%\n`);
    else out.push(`${op}${content}\n`);
  };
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
      for (; at < c.o; at++) writeLine('=', oldParts, at, oldSplit.bare);
      for (let i = 0; i < c.dels; i++) writeLine('-', oldParts, c.o + i, oldSplit.bare);
      for (let i = 0; i < c.ins; i++) writeLine('+', newParts, c.p + i, newSplit.bare);
      at = c.o + c.dels;
    }
    for (; at < oldEnd; at++) writeLine('=', oldParts, at, oldSplit.bare);
  }
  return out.join('');
}
