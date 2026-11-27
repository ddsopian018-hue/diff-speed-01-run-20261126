// Prefix-trimmed typed-array Myers with deletion-first tie-break, no-alloc patch writer.
//
// A faster drop-in for makefun-diff 1.0.0: run(input) returns exactly makefun-diff's
// patch of its input { old, new } as one JSON string, by the rule the competition
// states and the house baseline's index.js spells out in its header:
//
//   Lines. A text is cut after every "\n" (the only separator; a "\r" is part of
//   its line), and a last line with no "\n" is a line too. Two lines are equal only
//   when they are the same code units, newline or its absence included.
//
//   Edit script. The common prefix of lines is kept, then the common suffix of the
//   lines left. Between them, Myers's greedy search from the first lines: for
//   d = 0, 1, 2, ... edits and each diagonal k = x - y from -d to d in steps of 2,
//   the furthest point a path of d edits reaches on k is either one old line past
//   the furthest (d-1)-point on diagonal k - 1 (a deletion) or one new line past
//   the furthest (d-1)-point on diagonal k + 1 (an insertion), whichever lies
//   further into the old text, and the deletion when both reach the same point; a
//   move past the end of either text is no candidate, no edge diagonal is pruned,
//   and from that point the path follows every run of lines equal in both as far
//   as it goes. The first path to reach both ends is the script.
//
//   Patch. A line "makefun-diff/1 old=N new=M hunks=H deleted=D inserted=I", then
//   each hunk: "@ os ol ns nl", then one line per line it covers: "=" kept, "-"
//   deleted, "+" inserted. Each run of changes lists its deletions before its
//   insertions, shows up to 3 kept lines before and after it, and two runs at most
//   6 kept lines apart share a hunk. A line that ends its text with no newline is
//   written with one and followed by a line "%". Identical texts are the first
//   line alone.
//
// Speed comes from doing the same search on integers instead of strings and
// objects: every distinct line is interned once to a small integer id, the
// greedy search keeps its furthest-x per diagonal in one flat table (one packed
// row per edit distance, no object per cell, no linked list of path components,
// one table read per cell carried across the row), the script is recovered by
// walking that table backwards with the same deletion-first tie-break, and the
// patch is written as bare pieces (op, line) joined once, with no per-line
// string built. The id arrays carry one sentinel slot past their end, so the
// snake loop needs no bounds checks at all.

const KEEP = 0;
const DELETE = 1;
const INSERT = 2;

/** The kept lines a hunk shows before and after each change run. */
const CONTEXT = 3;

/** The trace table, shared across cases so its pages stay warm and no per-case allocation churns the GC. */
let trace = new Uint16Array(1 << 24);
let traceCap = 1 << 24;

/** A text's lines, each with its "\n" (the last one without, when the text does not end in one). */
function tokenize(text) {
  const lines = [];
  const len = text.length;
  let start = 0;
  for (;;) {
    const idx = text.indexOf('\n', start);
    if (idx === -1) {
      if (start < len) lines.push(text.slice(start));
      break;
    }
    lines.push(text.slice(start, idx + 1));
    start = idx + 1;
    if (start === len) break;
  }
  return lines;
}

/**
 * Both texts' lines as integer ids, one id per distinct line string, shared
 * across the two texts so equal lines compare as equal integers. The line
 * strings themselves are kept (in `aLines` / `bLines`) for the patch output.
 */
function intern(aLines, bLines) {
  const ids = new Map();
  const A = new Int32Array(aLines.length);
  const B = new Int32Array(bLines.length);
  let next = 0;
  for (let i = 0; i < aLines.length; i++) {
    const s = aLines[i];
    let id = ids.get(s);
    if (id === undefined) {
      id = next++;
      ids.set(s, id);
    }
    A[i] = id;
  }
  for (let i = 0; i < bLines.length; i++) {
    const s = bLines[i];
    let id = ids.get(s);
    if (id === undefined) {
      id = next++;
      ids.set(s, id);
    }
    B[i] = id;
  }
  return [A, B];
}

/**
 * The edit script of A[a0..a1) into B[b0..b1) as a flat array of
 * [kind, count, kind, count, ...] runs, kind 0 keep / 1 delete / 2 insert,
 * exactly the script makefun-diff's greedy search finds: deletion-first on
 * ties, no edge-diagonal pruning, every equal run followed to its end.
 *
 * The two texts' ids are copied into padded arrays with one sentinel slot
 * past their end (-1 for the old, -2 for the new), so the snake loop needs
 * no bounds checks: the sentinels never compare equal, to each other or to
 * any id. The search keeps its furthest-x per diagonal in the shared trace
 * table, row d packed at triangular offset d*(d+1)/2 with d+1 slots; a row's
 * slot j holds diagonal k = 2j - d, its deletion candidate is the previous
 * row's slot j - 1 and its insertion candidate the previous row's slot j.
 * Each slot holds the furthest old-lines-consumed count plus one (0 = no
 * path); a slot the search skips is written 0, so a stale value from an
 * earlier case can never be read.
 */
function editRuns(A, B, a0, a1, b0, b1) {
  const N = a1 - a0;
  const M = b1 - b0;
  if (N === 0 && M === 0) return [];

  // The two texts' ids, padded with one sentinel slot each.
  const A2 = new Int32Array(N + 1);
  A2.set(A.subarray(a0, a1));
  A2[N] = -1;
  const B2 = new Int32Array(M + 1);
  B2.set(B.subarray(b0, b1));
  B2[M] = -2;

  // The trace, as narrow as the values allow: X + 1 fits in 16 bits while
  // the old text stays under 65,534 lines; a longer text upgrades the table
  // to 32 bits instead of ever wrapping a value. The table only ever grows
  // in its own type, so a value it already holds always still fits. It
  // grows lazily, row by row, to the edit distance the search actually
  // reaches — never to the N + M worst case, which would reserve gigabytes
  // for a search that stops at a few thousand edits.
  if (N >= 65534 && trace.BYTES_PER_ELEMENT === 2) {
    trace = new Int32Array(traceCap);
  }
  let tr = trace;

  // d = 0: the opening run of equal lines.
  let x = 0;
  let y = 0;
  while (A2[x] === B2[y]) {
    x++;
    y++;
  }
  tr[0] = x + 1;
  if (x === N && y === M) return [KEEP, x];

  // The greedy search. tr[off + j] is slot j of row d; the previous row's
  // slot j is read once and carried into the next iteration as slot j - 1's.
  let D = -1;
  let kD = 0;
  outer: for (let d = 1; d <= N + M; d++) {
    const off = (d * (d + 1)) >> 1;
    const prev = ((d - 1) * d) >> 1;
    if (off + d + 1 > traceCap) {
      let next = traceCap;
      while (next < off + d + 1) next *= 2;
      const bigger = new tr.constructor(next);
      bigger.set(tr);
      trace = bigger;
      traceCap = next;
      tr = bigger;
    }
    let pprev = 0;
    for (let j = 0, k = -d; j <= d; j++, k += 2) {
      const pcur = j < d ? tr[prev + j] : 0;
      const xv1 = pprev;
      const xv2 = pcur;
      // The two candidates as furthest-old-counts, -1 when there is none:
      // the deletion's is xv1 (one old line past X_{k-1}), the insertion's
      // xv2 - 1 (X_{k+1} itself). The deletion needs an old line left, the
      // insertion a new one; the further one wins, the deletion on a tie.
      const xd = xv1 !== 0 && xv1 <= N ? xv1 : -1;
      const xi = xv2 !== 0 && xv2 - k - 2 < M ? xv2 - 1 : -1;
      const cx0 = xd >= xi ? xd : xi;
      if (cx0 < 0) {
        tr[off + j] = 0;
        pprev = pcur;
        continue;
      }
      let cx = cx0;
      let cy = cx0 - k;
      while (A2[cx] === B2[cy]) {
        cx++;
        cy++;
      }
      tr[off + j] = cx + 1;
      if (cx === N && cy === M) {
        D = d;
        kD = k;
        break outer;
      }
      pprev = pcur;
    }
  }
  if (D < 0) throw new Error('makefun-diff: the search ended without reaching both ends');

  // Walk the table backwards from (D, kD): at each step the same two
  // candidates decide the edit, the deletion when both reach one point, and
  // the run of equal lines before it is the snake that led here.
  const rev = [];
  x = N;
  y = M;
  for (let d = D; d >= 1; d--) {
    const k = x - y;
    const j = (k + d) >> 1;
    const prev = ((d - 1) * d) >> 1;
    const xv1 = j > 0 ? tr[prev + j - 1] : 0;
    const xv2 = j < d ? tr[prev + j] : 0;
    const delOk = xv1 !== 0 && xv1 <= N;
    const insOk = xv2 !== 0 && xv2 - k - 2 < M;
    let isDel;
    if (delOk && insOk) isDel = xv1 >= xv2 - 1;
    else if (delOk) isDel = true;
    else if (insOk) isDel = false;
    else throw new Error('makefun-diff: the backtrack found no path');
    let px;
    let py;
    if (isDel) {
      px = xv1 - 1;
      py = px - (k - 1);
    } else {
      px = xv2 - 1;
      py = px - (k + 1);
    }
    const sx = isDel ? px + 1 : px;
    const sy = isDel ? py : py + 1;
    const snake = x - sx;
    if (snake > 0) {
      rev.push(KEEP, snake);
    }
    rev.push(isDel ? DELETE : INSERT, 1);
    x = px;
    y = py;
  }
  if (x > 0) rev.push(KEEP, x);

  // Reverse the walk into forward runs, merging neighbours of one kind.
  const runs = [];
  for (let i = rev.length - 2; i >= 0; i -= 2) {
    const kind = rev[i];
    const count = rev[i + 1];
    const n = runs.length;
    if (n >= 2 && runs[n - 2] === kind) runs[n - 1] += count;
    else runs.push(kind, count);
  }
  return runs;
}

/** One line as the patch writes it: its op, the line, and "%" on a line of its own when it had no newline. */
function pushLine(out, op, line) {
  if (line.endsWith('\n')) {
    out.push(op, line);
  } else {
    out.push(op, line, '\n', '%\n');
  }
}

/** make.fun's own patch of input.old into input.new, as one string. */
export function run(input) {
  if (input === null || typeof input !== 'object' || typeof input.old !== 'string' || typeof input.new !== 'string') {
    throw new TypeError('makefun-diff: the input is { old, new }, two strings');
  }
  const oldText = input.old;
  const newText = input.new;
  if (oldText === newText) {
    // Identical texts are the header line alone; count the lines once.
    let n = 0;
    if (oldText.length > 0) {
      n = 1;
      let at = 0;
      for (;;) {
        const idx = oldText.indexOf('\n', at);
        if (idx === -1) break;
        n++;
        at = idx + 1;
        if (at === oldText.length) {
          n--;
          break;
        }
      }
    }
    return `makefun-diff/1 old=${n} new=${n} hunks=0 deleted=0 inserted=0\n`;
  }

  const aLines = tokenize(oldText);
  const bLines = tokenize(newText);
  const n = aLines.length;
  const m = bLines.length;
  const [A, B] = intern(aLines, bLines);

  // The common prefix, then the common suffix of what is left.
  let prefix = 0;
  while (prefix < n && prefix < m && A[prefix] === B[prefix]) prefix++;
  let suffix = 0;
  while (suffix < n - prefix && suffix < m - prefix && A[n - 1 - suffix] === B[m - 1 - suffix]) suffix++;

  const runs = [];
  if (prefix > 0) runs.push(KEEP, prefix);
  runs.push(...editRuns(A, B, prefix, n - suffix, prefix, m - suffix));
  if (suffix > 0) {
    const len = runs.length;
    if (len >= 2 && runs[len - 2] === KEEP) runs[len - 1] += suffix;
    else runs.push(KEEP, suffix);
  }

  // The change runs: each a stretch of deletions and insertions between two kept lines, at old line o and new line p.
  const changes = [];
  let o = 0;
  let p = 0;
  let deleted = 0;
  let inserted = 0;
  for (let i = 0; i < runs.length; i += 2) {
    const kind = runs[i];
    const count = runs[i + 1];
    if (kind === KEEP) {
      o += count;
      p += count;
      continue;
    }
    let c = changes[changes.length - 1];
    if (c === undefined || c.o + c.dels !== o || c.p + c.ins !== p) {
      c = { o, p, dels: 0, ins: 0 };
      changes.push(c);
    }
    if (kind === DELETE) {
      c.dels += count;
      o += count;
      deleted += count;
    } else {
      c.ins += count;
      p += count;
      inserted += count;
    }
  }

  // The hunks: change runs at most 2 * CONTEXT kept lines apart share one.
  const hunks = [];
  for (const c of changes) {
    const h = hunks[hunks.length - 1];
    const prev = h === undefined ? undefined : h[h.length - 1];
    if (prev !== undefined && c.o - (prev.o + prev.dels) <= 2 * CONTEXT) h.push(c);
    else hunks.push([c]);
  }

  const out = [`makefun-diff/1 old=${n} new=${m} hunks=${hunks.length} deleted=${deleted} inserted=${inserted}\n`];
  for (const h of hunks) {
    const first = h[0];
    const last = h[h.length - 1];
    const oldStart = Math.max(0, first.o - CONTEXT);
    const newStart = first.p - (first.o - oldStart);
    const after = Math.min(CONTEXT, n - (last.o + last.dels));
    const oldEnd = last.o + last.dels + after;
    const newEnd = last.p + last.ins + after;
    out.push(`@ ${oldStart + 1} ${oldEnd - oldStart} ${newStart + 1} ${newEnd - newStart}\n`);
    let at = oldStart;
    for (const c of h) {
      for (; at < c.o; at++) pushLine(out, '=', aLines[at]);
      for (let i = 0; i < c.dels; i++) pushLine(out, '-', aLines[c.o + i]);
      for (let i = 0; i < c.ins; i++) pushLine(out, '+', bLines[c.p + i]);
      at = c.o + c.dels;
    }
    for (; at < oldEnd; at++) pushLine(out, '=', aLines[at]);
  }
  return out.join('');
}
