// Nonogram solver: exact line solving by forward/backward dynamic programming,
// constraint propagation to a fixed point, and depth-first search that branches
// on a whole line's completions when there are few of them, else on one cell.
// Written from scratch for make.fun's "Build the best nonogram solver" bounty.
//
// Performance notes: line solving reuses preallocated scratch buffers (no
// allocation in the hot loop), and propagation is incremental — a search child
// re-solves only the lines its branch touched, not the whole grid.
//
// Determinism: the search is budgeted by node count only. It never reads the
// wall clock, randomness, or the environment for variation, so two runs on the
// same input produce byte-identical output.
//
// Usage: node main.ts — reads /input/<id>/puzzle.txt (or $MAKEFUN_INPUT_DIR)
// and writes /output/<id>/solution.txt (or $MAKEFUN_OUTPUT_DIR).
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const UNKNOWN = 0;
const FILLED = 1;
const EMPTY = 2;

// Search budgets, counted in DFS nodes (deterministic, never wall-clock).
// A puzzle that exhausts its budget is answered with its best propagated grid.
// Kept small on purpose: the 60-70-cell instances grow astronomic trees
// (150,000+ nodes without a solution on the practice set), and a node there
// costs ~1-2 ms, so a large budget would only burn the 60 s wall and risk
// timing out the whole run. The solvable tiers finish in a few hundred nodes.
const NODES_PER_PUZZLE = 1500;
const NODES_TOTAL = 10000;
// Branch on a line's completions only when it has at most this many.
const COMPLETION_CAP = 64;

let nodeCount = 0;
let nodeLimit = Infinity;
// Probing work budget, counted in trial propagations (deterministic).
let probeWork = 0;
const PROBE_TRIAL_BUDGET = 150000;
const PROBE_MAX_DEPTH = 0;
// Per probe call: stop after this many trials, or after this many trials
// with nothing forced (a "white" puzzle where probing does not pay).
const PROBE_CALL_TRIAL_CAP = 20000;
const PROBE_EARLY_ABORT_TRIALS = 3000;

/** Parse puzzle.txt: "W H", then H row clues, then W column clues. */
function parsePuzzle(text) {
  const lines = text.trim().split('\n');
  const [width, height] = lines[0].split(' ').map(Number);
  const clue = (l) => (l.trim() === '0' ? [] : l.trim().split(/\s+/).map(Number));
  return {
    width,
    height,
    rows: lines.slice(1, 1 + height).map(clue),
    cols: lines.slice(1 + height, 1 + height + width).map(clue),
  };
}

/** Per-puzzle scratch: reusable buffers, sized for the largest line/clue. */
function makeScratch(puz) {
  const maxL = Math.max(puz.width, puz.height);
  let maxK = 0;
  for (const c of [...puz.rows, ...puz.cols]) if (c.length > maxK) maxK = c.length;
  return {
    fPre: new Int32Array(maxL + 1),
    ePre: new Int32Array(maxL + 1),
    pref: new Uint8Array((maxK + 1) * (maxL + 1)),
    suff: new Uint8Array((maxK + 1) * (maxL + 2)),
    canEmpty: new Uint8Array(maxL),
    mark: new Int32Array(maxL + 1),
    ways: new Float64Array((maxK + 1) * (maxL + 1)),
    rowBuf: new Int8Array(puz.width),
    rowOut: new Int8Array(puz.width),
    colBuf: new Int8Array(puz.height),
    colOut: new Int8Array(puz.height),
    branchBuf: new Int8Array(maxL),
    enumCur: new Int8Array(maxL),
    trialA: new Int8Array(puz.width * puz.height),
    trialB: new Int8Array(puz.width * puz.height),
    probeRD: new Uint8Array(puz.height),
    probeCD: new Uint8Array(puz.width),
    maxL,
    maxK,
  };
}

/**
 * Solve one line exactly: write into `out` every cell all completions agree on
 * (UNKNOWN where completions disagree). Returns false on contradiction.
 * Uses the shared scratch buffers `ls`; `line`/`out` are the caller's arrays.
 */
function solveLine(line, clue, out, ls) {
  const L = line.length;
  const k = clue.length;
  const { fPre, ePre, pref, suff, canEmpty, mark } = ls;
  // The tables are shared scratch: clear them, since the DP below reads
  // edge cells (pref[j][0], suff[j][L]) that it never writes.
  pref.fill(0);
  suff.fill(0);
  for (let i = 0; i < L; i++) {
    fPre[i + 1] = fPre[i] + (line[i] === FILLED ? 1 : 0);
    ePre[i + 1] = ePre[i] + (line[i] === EMPTY ? 1 : 0);
  }
  const noF = (a, b) => fPre[b] - fPre[a] === 0;
  const noE = (a, b) => ePre[b] - ePre[a] === 0;
  const W = L + 1;
  const W2 = L + 2;
  // pref[j*W+i]: blocks 0..j-1 fit inside cells [0, i).
  for (let i = 0; i <= L; i++) pref[i] = noF(0, i) ? 1 : 0;
  for (let j = 1; j <= k; j++) {
    const len = clue[j - 1];
    const base = j * W;
    const prev = (j - 1) * W;
    for (let i = 1; i <= L; i++) {
      let ok = 0;
      if (line[i - 1] !== FILLED && pref[base + i - 1]) ok = 1;
      const s = i - len;
      if (!ok && s >= 0 && noE(s, i)) {
        if (j === 1) ok = pref[s] ? 1 : 0;
        else if (s >= 1 && line[s - 1] !== FILLED && pref[prev + s - 1]) ok = 1;
      }
      pref[base + i] = ok;
    }
  }
  if (!pref[k * W + L]) return false;
  // suff[j*W2+i]: blocks j..k-1 fit inside cells [i, L).
  for (let i = 0; i <= L; i++) suff[k * W2 + i] = noF(i, L) ? 1 : 0;
  for (let j = k - 1; j >= 0; j--) {
    const len = clue[j];
    const base = j * W2;
    const next = (j + 1) * W2;
    for (let i = L - 1; i >= 0; i--) {
      let ok = 0;
      if (line[i] !== FILLED && suff[base + i + 1]) ok = 1;
      const e = i + len;
      if (!ok && e <= L && noE(i, e)) {
        if (j === k - 1) ok = suff[k * W2 + e] ? 1 : 0;
        else if (e < L && line[e] !== FILLED && suff[next + e + 1]) ok = 1;
      }
      suff[base + i] = ok;
    }
  }
  canEmpty.fill(0, 0, L);
  for (let c = 0; c < L; c++) {
    if (line[c] === FILLED) continue;
    for (let j = 0; j <= k; j++) {
      if (pref[j * W + c] && suff[j * W2 + c + 1]) {
        canEmpty[c] = 1;
        break;
      }
    }
  }
  mark.fill(0, 0, L + 1);
  for (let j = 0; j < k; j++) {
    const len = clue[j];
    for (let s = 0; s + len <= L; s++) {
      if (!noE(s, s + len)) continue;
      const left = j === 0 ? pref[s] === 1
        : s >= 1 && line[s - 1] !== FILLED && pref[j * W + s - 1] === 1;
      if (!left) continue;
      const e = s + len;
      const right = j === k - 1 ? suff[k * W2 + e] === 1
        : e < L && line[e] !== FILLED && suff[(j + 1) * W2 + e + 1] === 1;
      if (!right) continue;
      mark[s]++;
      mark[e]--;
    }
  }
  let run = 0;
  for (let c = 0; c < L; c++) {
    run += mark[c];
    const f = run > 0;
    const e = canEmpty[c] === 1;
    if (!f && !e) return false;
    out[c] = f && e ? UNKNOWN : f ? FILLED : EMPTY;
  }
  return true;
}

/** Does a full line's filled cells match its clue exactly? */
function lineMatches(line, clue) {
  let j = 0;
  let run = 0;
  for (let i = 0; i < line.length; i++) {
    if (line[i] === FILLED) run++;
    else if (run > 0) {
      if (j >= clue.length || clue[j] !== run) return false;
      j++;
      run = 0;
    }
  }
  if (run > 0) {
    if (j >= clue.length || clue[j] !== run) return false;
    j++;
  }
  return j === clue.length;
}

/**
 * Propagate line solving to a fixed point, starting from the dirty lines
 * given (rowDirty/colDirty are consumed). Returns 'solved', 'stuck' or
 * 'contradiction'.
 */
function propagate(puz, grid, ls, rowDirty, colDirty) {
  const { width: W, height: H, rows, cols } = puz;
  for (;;) {
    let changed = false;
    for (let y = 0; y < H; y++) {
      if (!rowDirty[y]) continue;
      rowDirty[y] = 0;
      let unk = 0;
      for (let x = 0; x < W; x++) {
        const v = grid[y * W + x];
        ls.rowBuf[x] = v;
        if (v === UNKNOWN) unk++;
      }
      if (unk === 0) {
        if (!lineMatches(ls.rowBuf, rows[y])) return 'contradiction';
        continue;
      }
      if (!solveLine(ls.rowBuf, rows[y], ls.rowOut, ls)) return 'contradiction';
      for (let x = 0; x < W; x++) {
        if (ls.rowOut[x] !== ls.rowBuf[x]) {
          grid[y * W + x] = ls.rowOut[x];
          colDirty[x] = 1;
          changed = true;
        }
      }
    }
    for (let x = 0; x < W; x++) {
      if (!colDirty[x]) continue;
      colDirty[x] = 0;
      let unk = 0;
      for (let y = 0; y < H; y++) {
        const v = grid[y * W + x];
        ls.colBuf[y] = v;
        if (v === UNKNOWN) unk++;
      }
      if (unk === 0) {
        if (!lineMatches(ls.colBuf, cols[x])) return 'contradiction';
        continue;
      }
      if (!solveLine(ls.colBuf, cols[x], ls.colOut, ls)) return 'contradiction';
      for (let y = 0; y < H; y++) {
        if (ls.colOut[y] !== ls.colBuf[y]) {
          grid[y * W + x] = ls.colOut[y];
          rowDirty[y] = 1;
          changed = true;
        }
      }
    }
    if (!changed) break;
  }
  for (let i = 0; i < grid.length; i++) if (grid[i] === UNKNOWN) return 'stuck';
  return 'solved';
}

/** Number of completions of a line, capped at `cap`. */
function countCompletions(line, clue, cap, ls) {
  const L = line.length;
  const k = clue.length;
  const { fPre, ePre, ways } = ls;
  // Shared scratch: clear it, since the DP reads ways[j][0], which it never writes.
  ways.fill(0);
  for (let i = 0; i < L; i++) {
    fPre[i + 1] = fPre[i] + (line[i] === FILLED ? 1 : 0);
    ePre[i + 1] = ePre[i] + (line[i] === EMPTY ? 1 : 0);
  }
  const noF = (a, b) => fPre[b] - fPre[a] === 0;
  const noE = (a, b) => ePre[b] - ePre[a] === 0;
  const W = L + 1;
  // ways[j*W+i]: ways to place blocks 0..j-1 inside cells [0, i).
  for (let i = 0; i <= L; i++) ways[i] = noF(0, i) ? 1 : 0;
  for (let j = 1; j <= k; j++) {
    const len = clue[j - 1];
    const base = j * W;
    const prev = (j - 1) * W;
    for (let i = 1; i <= L; i++) {
      let v = 0;
      if (line[i - 1] !== FILLED) v += ways[base + i - 1];
      const s = i - len;
      if (s >= 0 && noE(s, i)) {
        if (j === 1) v += ways[s];
        else if (s >= 1 && line[s - 1] !== FILLED) v += ways[prev + s - 1];
      }
      ways[base + i] = v > cap ? cap : v;
    }
  }
  return ways[k * W + L];
}

/**
 * Every completion of a line (FILLED inside blocks, EMPTY elsewhere), or null
 * when there are more than `cap`. Completions are listed leftmost-first.
 */
function enumerateCompletions(line, clue, cap, ls) {
  const L = line.length;
  const k = clue.length;
  const out = [];
  const cur = ls.enumCur;
  cur.fill(EMPTY, 0, L);
  function rec(j, pos) {
    if (out.length > cap) return;
    if (j === k) {
      for (let i = pos; i < L; i++) if (line[i] === FILLED) return;
      out.push(cur.slice(0, L));
      return;
    }
    const len = clue[j];
    for (let s = pos; s + len <= L; s++) {
      // Cells in [pos, s) stay empty: a FILLED one there is uncovered for
      // this and every later start, so stop the loop.
      let gapFilled = false;
      for (let i = pos; i < s; i++) {
        if (line[i] === FILLED) {
          gapFilled = true;
          break;
        }
      }
      if (gapFilled) break;
      let ok = true;
      for (let i = s; i < s + len; i++) {
        if (line[i] === EMPTY) {
          ok = false;
          break;
        }
      }
      if (!ok) continue;
      // The cell right after this block must be empty (it is the separator
      // before the next block, or trailing space after the last one): a
      // FILLED cell there cannot be covered by any later block.
      if (s + len < L && line[s + len] === FILLED) continue;
      for (let i = s; i < s + len; i++) cur[i] = FILLED;
      rec(j + 1, s + len + 1);
      for (let i = s; i < s + len; i++) cur[i] = EMPTY;
      if (out.length > cap) return;
    }
  }
  rec(0, 0);
  return out.length <= cap ? out : null;
}

/**
 * Probing: for each unknown cell, try it filled and empty (each on a copy,
 * propagated to a fixed point). A value that contradicts is ruled out; cells
 * both trials agree on are forced. Assumes `grid` is already at a fixed
 * point. Returns 'solved', 'stuck' or 'contradiction'. Bounded by the
 * deterministic trial budget PROBE_TRIAL_BUDGET.
 */
function probe(puz, grid, ls) {
  const { width: W, height: H } = puz;
  const startWork = probeWork;
  let forced = 0;
  for (let moved = true; moved;) {
    moved = false;
    for (let cell = 0; cell < grid.length; cell++) {
      if (grid[cell] !== UNKNOWN) continue;
      if (probeWork >= PROBE_TRIAL_BUDGET) return 'stuck';
      if (probeWork - startWork > PROBE_CALL_TRIAL_CAP) return 'stuck';
      if (probeWork - startWork > PROBE_EARLY_ABORT_TRIALS && forced === 0) return 'stuck';
      const y = (cell / W) | 0;
      const x = cell % W;
      // Trial A: cell filled.
      const tgA = ls.trialA;
      tgA.set(grid);
      tgA[cell] = FILLED;
      ls.probeRD.fill(0);
      ls.probeCD.fill(0);
      ls.probeRD[y] = 1;
      ls.probeCD[x] = 1;
      probeWork++;
      const stA = propagate(puz, tgA, ls, ls.probeRD, ls.probeCD);
      if (stA === 'solved') {
        grid.set(tgA);
        return 'solved';
      }
      // Trial B: cell empty.
      const tgB = ls.trialB;
      tgB.set(grid);
      tgB[cell] = EMPTY;
      ls.probeRD.fill(0);
      ls.probeCD.fill(0);
      ls.probeRD[y] = 1;
      ls.probeCD[x] = 1;
      probeWork++;
      const stB = propagate(puz, tgB, ls, ls.probeRD, ls.probeCD);
      if (stB === 'solved') {
        grid.set(tgB);
        return 'solved';
      }
      if (stA === 'contradiction' && stB === 'contradiction') return 'contradiction';
      if (stA === 'contradiction' || stB === 'contradiction') {
        grid[cell] = stA === 'contradiction' ? EMPTY : FILLED;
        forced++;
        const rd = new Uint8Array(H);
        const cd = new Uint8Array(W);
        rd[y] = 1;
        cd[x] = 1;
        const st = propagate(puz, grid, ls, rd, cd);
        if (st !== 'stuck') return st;
        moved = true;
        continue;
      }
      // Both trials stuck: keep what they agree on.
      let agreed = 0;
      const rd = new Uint8Array(H);
      const cd = new Uint8Array(W);
      for (let i = 0; i < grid.length; i++) {
        if (grid[i] === UNKNOWN && tgA[i] !== UNKNOWN && tgA[i] === tgB[i]) {
          grid[i] = tgA[i];
          rd[(i / W) | 0] = 1;
          cd[i % W] = 1;
          agreed++;
        }
      }
      if (agreed > 0) {
        forced += agreed;
        const st = propagate(puz, grid, ls, rd, cd);
        if (st !== 'stuck') return st;
        moved = true;
      }
    }
  }
  return 'stuck';
}

/**
 * Depth-first search. `rowDirty`/`colDirty` name the lines to (re-)solve first;
 * a child re-solves only the lines its branch touched. Returns a solved grid,
 * or null (contradiction, or the node budget ran out).
 */
function dfs(puz, grid, ls, rowDirty, colDirty, depth) {
  nodeCount++;
  if (nodeCount > nodeLimit) return null;
  let status = propagate(puz, grid, ls, rowDirty, colDirty);
  if (status === 'contradiction') return null;
  if (status === 'solved') return grid;
  if (depth <= PROBE_MAX_DEPTH && probeWork < PROBE_TRIAL_BUDGET) {
    status = probe(puz, grid, ls);
    if (status === 'contradiction') return null;
    if (status === 'solved') return grid;
  }
  const { width: W, height: H, rows, cols } = puz;
  // Branch on the most constrained line: fewest unknown cells.
  let lineIsRow = true;
  let lineIdx = 0;
  let lineLen = 0;
  let fewest = Infinity;
  for (let y = 0; y < H; y++) {
    let n = 0;
    for (let x = 0; x < W; x++) if (grid[y * W + x] === UNKNOWN) n++;
    if (n > 0 && n < fewest) {
      fewest = n;
      lineIsRow = true;
      lineIdx = y;
      lineLen = W;
    }
  }
  for (let x = 0; x < W; x++) {
    let n = 0;
    for (let y = 0; y < H; y++) if (grid[y * W + x] === UNKNOWN) n++;
    if (n > 0 && n < fewest) {
      fewest = n;
      lineIsRow = false;
      lineIdx = x;
      lineLen = H;
    }
  }
  // NOTE: branchBuf is sized maxL; use a subarray of exactly this line's
  // length — count/enumerate read line.length, and stale cells past it
  // would corrupt the branch.
  const buf = ls.branchBuf.subarray(0, lineLen);
  if (lineIsRow) {
    for (let x = 0; x < W; x++) buf[x] = grid[lineIdx * W + x];
  } else {
    for (let y = 0; y < H; y++) buf[y] = grid[y * W + lineIdx];
  }
  const clue = lineIsRow ? rows[lineIdx] : cols[lineIdx];
  const completions = countCompletions(buf, clue, COMPLETION_CAP + 1, ls);
  if (completions <= COMPLETION_CAP) {
    const all = enumerateCompletions(buf, clue, COMPLETION_CAP, ls);
    if (all) {
      for (const comp of all) {
        const g = grid.slice();
        const rd = new Uint8Array(H);
        const cd = new Uint8Array(W);
        if (lineIsRow) {
          rd[lineIdx] = 1;
          for (let x = 0; x < W; x++) {
            if (comp[x] !== g[lineIdx * W + x]) {
              g[lineIdx * W + x] = comp[x];
              cd[x] = 1;
            }
          }
        } else {
          cd[lineIdx] = 1;
          for (let y = 0; y < H; y++) {
            if (comp[y] !== g[y * W + lineIdx]) {
              g[y * W + lineIdx] = comp[y];
              rd[y] = 1;
            }
          }
        }
        const r = dfs(puz, g, ls, rd, cd, depth + 1);
        if (r) return r;
        if (nodeCount > nodeLimit) return null;
      }
      return null;
    }
  }
  // Too many completions: branch on one cell of that line instead.
  // First unknown cell of the line with the fewest unknowns (re-scan cheaply).
  let cell = -1;
  let bestN = Infinity;
  for (let y = 0; y < H; y++) {
    let n = 0;
    let first = -1;
    for (let x = 0; x < W; x++) {
      if (grid[y * W + x] === UNKNOWN) {
        n++;
        if (first < 0) first = y * W + x;
      }
    }
    if (n > 0 && n < bestN) {
      bestN = n;
      cell = first;
    }
  }
  for (let x = 0; x < W; x++) {
    let n = 0;
    let first = -1;
    for (let y = 0; y < H; y++) {
      if (grid[y * W + x] === UNKNOWN) {
        n++;
        if (first < 0) first = y * W + x;
      }
    }
    if (n > 0 && n < bestN) {
      bestN = n;
      cell = first;
    }
  }
  for (const v of [FILLED, EMPTY]) {
    const g = grid.slice();
    g[cell] = v;
    const rd = new Uint8Array(H);
    const cd = new Uint8Array(W);
    rd[(cell / W) | 0] = 1;
    cd[cell % W] = 1;
    const r = dfs(puz, g, ls, rd, cd, depth + 1);
    if (r) return r;
    if (nodeCount > nodeLimit) return null;
  }
  return null;
}

/** Solve one puzzle; returns a solved grid or null. */
function solvePuzzle(puz) {
  const ls = makeScratch(puz);
  const start = nodeCount;
  nodeLimit = Math.min(start + NODES_PER_PUZZLE, NODES_TOTAL);
  const rd = new Uint8Array(puz.height).fill(1);
  const cd = new Uint8Array(puz.width).fill(1);
  return dfs(puz, new Int8Array(puz.width * puz.height), ls, rd, cd, 0);
}

/** Best-effort grid when search fails: propagate once, unknowns as empty. */
function bestEffort(puz) {
  const ls = makeScratch(puz);
  const grid = new Int8Array(puz.width * puz.height);
  const rd = new Uint8Array(puz.height).fill(1);
  const cd = new Uint8Array(puz.width).fill(1);
  propagate(puz, grid, ls, rd, cd);
  return grid;
}

function gridText(puz, grid) {
  const out = [];
  for (let y = 0; y < puz.height; y++) {
    let row = '';
    for (let x = 0; x < puz.width; x++) {
      row += grid[y * puz.width + x] === FILLED ? '#' : '.';
    }
    out.push(row);
  }
  return out.join('\n') + '\n';
}

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
for (const id of readdirSync(I).sort()) {
  const puz = parsePuzzle(readFileSync(join(I, id, 'puzzle.txt'), 'utf8'));
  const solved = nodeCount < NODES_TOTAL ? solvePuzzle(puz) : null;
  const grid = solved ?? bestEffort(puz);
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'solution.txt'), gridText(puz, grid));
}
