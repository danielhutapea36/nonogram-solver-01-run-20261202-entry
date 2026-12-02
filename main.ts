// Nonogram solver — make.fun bounty entry
// "Build the best nonogram solver, 2 December 2026" (nonogram-solver-01-run-20261202)
//
// One program answers all 10 instances of a set in a single run:
//   node /bot/main.ts   (Node 22, standard library only, nothing installed)
// It reads /input/<id>/puzzle.txt and writes /output/<id>/solution.txt
// (one line a row, '#' filled, '.' empty).
//
// Algorithm (written from scratch for this entry):
//   1. Exact line solving: a forward/backward dynamic program over each row and
//      column finds the cells every consistent placement of its clue agrees on
//      (and detects contradiction). Lines are re-solved to a fixed point with a
//      dirty-line queue, so only lines touched by a change are revisited.
//   2. Probing: each unknown cell is tried both ways with propagation; a value
//      that contradicts is ruled out, and cells both trials agree on are forced.
//      A probe pass stops early when it forces almost nothing, so the big
//      puzzles (where probing is weak) do not burn the budget on it.
//   3. Depth-first search, branching on the line (row or column) with the fewest
//      consistent placements and trying each placement in turn, propagating
//      after every choice. Placement counts come from a capped counting DP.
//   4. A bounded randomized fallback: the same line search, but placements are
//      sampled uniformly at random (count-guided, fixed seed) instead of taken
//      in lexicographic order, so a different corner of the search tree is tried.
//
// Determinism is structural: every budget is counted in line solves (never the
// wall clock), the random fallback uses fixed seeds, and there is no Date.now,
// Math.random, network access or environment-dependent branching anywhere.
// Two runs on the same set write byte-identical outputs.
//
// Work budgets are a pure function of puzzle size, so the whole set fits the
// 60-second wall with margin (measured locally, see README.md).

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const UNKNOWN = 0;
const FILLED = 1;
const EMPTY = 2;

const INPUT_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

// Work budget (line solves) for one puzzle, by its cell count. The small and
// medium puzzles solve far below these caps; the caps only bound the time the
// big puzzles can burn while searching.
function budgetFor(cells) {
  if (cells <= 900) return 40000;
  if (cells <= 2500) return 150000;
  return 100000;
}
// Extra work for the randomized fallback phase on a puzzle the DFS did not solve.
const SAMPLED_EXTRA_WORK = 20000;
// How many sampled placements to try at one node of the randomized fallback.
const SAMPLED_TRIES = 32;

/** Parse puzzle.txt: "<width> <height>", then row clues, then column clues. */
function readPuzzle(text) {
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

/** Write solution.txt for a grid: '#' filled, '.' anything else. */
function gridText(puzzle, grid) {
  const out = [];
  for (let y = 0; y < puzzle.height; y++) {
    let row = '';
    for (let x = 0; x < puzzle.width; x++) row += grid[y * puzzle.width + x] === FILLED ? '#' : '.';
    out.push(row);
  }
  return out.join('\n') + '\n';
}

class Solver {
  constructor(puzzle, budget) {
    this.p = puzzle;
    this.W = puzzle.width;
    this.H = puzzle.height;
    this.budget = budget;
    this.work = 0; // line solves spent (the only budget that matters)
    this.over = false;
    const maxL = Math.max(this.W, this.H);
    let maxK = 0;
    for (const c of [...puzzle.rows, ...puzzle.cols]) maxK = Math.max(maxK, c.length);
    this.maxL = maxL;
    this.maxK = maxK;
    // Scratch buffers, allocated once and reused by every line solve.
    this.prefF = new Int32Array(maxL + 1);
    this.prefE = new Int32Array(maxL + 1);
    this.fwd = new Uint8Array((maxK + 1) * (maxL + 1));
    this.bwd = new Uint8Array((maxK + 1) * (maxL + 2));
    this.canEmpty = new Uint8Array(maxL);
    this.fillMark = new Int32Array(maxL + 1);
    this.lineBuf = new Int8Array(maxL);
    this.outBuf = new Int8Array(maxL);
    this.rFlag = new Uint8Array(this.H);
    this.cFlag = new Uint8Array(this.W);
    this.rStack = new Int32Array(this.H);
    this.cStack = new Int32Array(this.W);
    this.changed = new Int32Array(this.W * this.H);
    this.changedN = 0;
  }

  // Seeded PRNG (mulberry32): deterministic across runs.
  static rng(seed) {
    let a = seed >>> 0;
    return () => {
      a |= 0; a = (a + 0x6D2B79F5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  // Raise the work budget (used to grant the randomized fallback its own share).
  extendBudget(extra) {
    this.budget += extra;
    this.over = false;
  }

  // Solve one line exactly: line[0..L) against clue. Writes the cells every
  // consistent placement agrees on into out. Returns false on contradiction.
  solveLine(line, L, clue, out) {
    const k = clue.length;
    this.fwd.fill(0);
    this.bwd.fill(0);
    const prefF = this.prefF, prefE = this.prefE;
    prefF[0] = 0; prefE[0] = 0;
    for (let i = 0; i < L; i++) {
      prefF[i + 1] = prefF[i] + (line[i] === FILLED ? 1 : 0);
      prefE[i + 1] = prefE[i] + (line[i] === EMPTY ? 1 : 0);
    }
    const noF = (a, b) => prefF[b] - prefF[a] === 0;
    const noE = (a, b) => prefE[b] - prefE[a] === 0;
    const W1 = L + 1, W2 = L + 2;
    const fwd = this.fwd, bwd = this.bwd;
    // fwd[j][i]: blocks 0..j-1 fit in cells [0, i).
    for (let i = 0; i <= L; i++) fwd[i] = noF(0, i) ? 1 : 0;
    for (let j = 1; j <= k; j++) {
      const len = clue[j - 1];
      const base = j * W1, pbase = (j - 1) * W1;
      for (let i = 1; i <= L; i++) {
        let ok = 0;
        if (line[i - 1] !== FILLED && fwd[base + i - 1]) ok = 1;
        else {
          const s = i - len;
          if (s >= 0 && noE(s, i)) {
            if (j === 1) ok = fwd[s] ? 1 : 0;
            else if (s >= 1 && line[s - 1] !== FILLED && fwd[pbase + s - 1]) ok = 1;
          }
        }
        fwd[base + i] = ok;
      }
    }
    if (!fwd[k * W1 + L]) return false;
    // bwd[j][i]: blocks j..k-1 fit in cells [i, L).
    for (let i = 0; i <= L; i++) bwd[k * W2 + i] = noF(i, L) ? 1 : 0;
    for (let j = k - 1; j >= 0; j--) {
      const len = clue[j];
      const base = j * W2, nbase = (j + 1) * W2;
      for (let i = L - 1; i >= 0; i--) {
        let ok = 0;
        if (line[i] !== FILLED && bwd[base + i + 1]) ok = 1;
        else {
          const e = i + len;
          if (e <= L && noE(i, e)) {
            if (j === k - 1) ok = bwd[k * W2 + e] ? 1 : 0;
            else if (e < L && line[e] !== FILLED && bwd[nbase + e + 1]) ok = 1;
          }
        }
        bwd[base + i] = ok;
      }
    }
    // A cell can be empty when some split of the blocks fits around it; it can
    // be filled when some block covers it with both sides fitting.
    const canEmpty = this.canEmpty, fillMark = this.fillMark;
    for (let c = 0; c < L; c++) canEmpty[c] = 0;
    for (let c = 0; c <= L; c++) fillMark[c] = 0;
    for (let c = 0; c < L; c++) {
      if (line[c] === FILLED) continue;
      for (let j = 0; j <= k; j++) {
        if (fwd[j * W1 + c] && bwd[j * W2 + c + 1]) { canEmpty[c] = 1; break; }
      }
    }
    for (let j = 0; j < k; j++) {
      const len = clue[j];
      const base = j * W1, nbase = (j + 1) * W2;
      for (let s = 0; s + len <= L; s++) {
        if (!noE(s, s + len)) continue;
        const left = j === 0 ? fwd[s] === 1 : s >= 1 && line[s - 1] !== FILLED && fwd[base + s - 1] === 1;
        if (!left) continue;
        const e = s + len;
        const right = j === k - 1 ? bwd[k * W2 + e] === 1 : e < L && line[e] !== FILLED && bwd[nbase + e + 1] === 1;
        if (!right) continue;
        fillMark[s]++; fillMark[e]--;
      }
    }
    let run = 0;
    for (let c = 0; c < L; c++) {
      run += fillMark[c];
      const f = run > 0, e = canEmpty[c] === 1;
      if (!f && !e) return false;
      out[c] = f && e ? UNKNOWN : f ? FILLED : EMPTY;
    }
    return true;
  }

  // Line solving to a fixed point on grid (changed in place), starting from the
  // dirty lines given (all of them when null). The changed cells of this call
  // are recorded in this.changed[0..this.changedN). Returns
  // 'solved' | 'stuck' | 'contradiction' | 'budget'.
  propagate(grid, dirtyRows, dirtyCols) {
    const W = this.W, H = this.H, rows = this.p.rows, cols = this.p.cols;
    this.changedN = 0;
    const rFlag = this.rFlag, cFlag = this.cFlag;
    rFlag.fill(0); cFlag.fill(0);
    let rTop = 0, cTop = 0;
    const pushR = (y) => { if (!rFlag[y]) { rFlag[y] = 1; this.rStack[rTop++] = y; } };
    const pushC = (x) => { if (!cFlag[x]) { cFlag[x] = 1; this.cStack[cTop++] = x; } };
    if (dirtyRows) { for (let i = 0; i < dirtyRows.length; i++) pushR(dirtyRows[i]); }
    else for (let y = 0; y < H; y++) pushR(y);
    if (dirtyCols) { for (let i = 0; i < dirtyCols.length; i++) pushC(dirtyCols[i]); }
    else for (let x = 0; x < W; x++) pushC(x);
    const lineBuf = this.lineBuf, outBuf = this.outBuf;
    while (rTop > 0 || cTop > 0) {
      while (rTop > 0) {
        const y = this.rStack[--rTop]; rFlag[y] = 0;
        let unk = 0;
        const base = y * W;
        for (let x = 0; x < W; x++) { lineBuf[x] = grid[base + x]; if (lineBuf[x] === UNKNOWN) unk++; }
        if (unk === 0) continue;
        if (++this.work > this.budget) { this.over = true; return 'budget'; }
        if (!this.solveLine(lineBuf, W, rows[y], outBuf)) return 'contradiction';
        for (let x = 0; x < W; x++) {
          if (outBuf[x] !== lineBuf[x]) { grid[base + x] = outBuf[x]; this.changed[this.changedN++] = base + x; pushC(x); }
        }
      }
      while (cTop > 0) {
        const x = this.cStack[--cTop]; cFlag[x] = 0;
        let unk = 0;
        for (let y = 0; y < H; y++) { lineBuf[y] = grid[y * W + x]; if (lineBuf[y] === UNKNOWN) unk++; }
        if (unk === 0) continue;
        if (++this.work > this.budget) { this.over = true; return 'budget'; }
        if (!this.solveLine(lineBuf, H, cols[x], outBuf)) return 'contradiction';
        for (let y = 0; y < H; y++) {
          if (outBuf[y] !== lineBuf[y]) { grid[y * W + x] = outBuf[y]; this.changed[this.changedN++] = y * W + x; pushR(y); }
        }
      }
    }
    for (let i = 0; i < grid.length; i++) if (grid[i] === UNKNOWN) return 'stuck';
    return 'solved';
  }

  // Number of placements of clue in line[0..L) consistent with its known cells,
  // capped at cap + 1 (so "cap + 1" means "more than cap").
  countPlacements(line, L, clue, cap) {
    const k = clue.length;
    const prefF = this.prefF, prefE = this.prefE;
    prefF[0] = 0; prefE[0] = 0;
    for (let i = 0; i < L; i++) {
      prefF[i + 1] = prefF[i] + (line[i] === FILLED ? 1 : 0);
      prefE[i + 1] = prefE[i] + (line[i] === EMPTY ? 1 : 0);
    }
    const noF = (a, b) => prefF[b] - prefF[a] === 0;
    const noE = (a, b) => prefE[b] - prefE[a] === 0;
    let dp = new Array(L + 1).fill(0);
    for (let i = 0; i <= L; i++) dp[i] = noF(0, i) ? 1 : 0;
    for (let j = 1; j <= k; j++) {
      const len = clue[j - 1];
      const ndp = new Array(L + 1).fill(0);
      for (let i = 1; i <= L; i++) {
        let v = 0;
        if (line[i - 1] !== FILLED) v += ndp[i - 1];
        const s = i - len;
        if (s >= 0 && noE(s, i)) {
          if (j === 1) { if (noF(0, s)) v += 1; }
          else if (s >= 1 && line[s - 1] !== FILLED) v += dp[s - 1];
        }
        ndp[i] = v > cap ? cap + 1 : v;
      }
      dp = ndp;
    }
    return dp[L];
  }

  // Lazy enumeration of a line's placements (block lists [[start, end), ...]),
  // in lexicographic (leftmost-first) order.
  *enumPlacements(line, L, clue) {
    const k = clue.length;
    const cur = [];
    const hasF = (a, b) => { for (let i = a; i < b; i++) if (line[i] === FILLED) return true; return false; };
    const hasE = (a, b) => { for (let i = a; i < b; i++) if (line[i] === EMPTY) return true; return false; };
    function* rec(j, pos) {
      if (j === k) { if (!hasF(pos, L)) yield cur.slice(); return; }
      const len = clue[j];
      for (let s = pos; s + len <= L; s++) {
        if (hasF(pos, s)) break; // a filled cell before s would stay uncovered
        if (hasE(s, s + len)) { if (line[s] === FILLED) break; continue; }
        if (j < k - 1 && s + len < L && line[s + len] === FILLED) { if (line[s] === FILLED) break; continue; }
        cur.push([s, s + len]);
        yield* rec(j + 1, j === k - 1 ? s + len : s + len + 1);
        cur.pop();
        if (line[s] === FILLED) break; // this block must start here to cover it
      }
    }
    yield* rec(0, 0);
  }

  // Count-guided uniform placement sampling for one line (counts capped at 1e9).
  // Returns a block list or null when the line has no placement.
  samplePlacement(line, L, clue, rand) {
    const CAPN = 1e9;
    const k = clue.length;
    const prefF = this.prefF, prefE = this.prefE;
    prefF[0] = 0; prefE[0] = 0;
    for (let i = 0; i < L; i++) {
      prefF[i + 1] = prefF[i] + (line[i] === FILLED ? 1 : 0);
      prefE[i + 1] = prefE[i] + (line[i] === EMPTY ? 1 : 0);
    }
    const noF = (a, b) => prefF[b] - prefF[a] === 0;
    const noE = (a, b) => prefE[b] - prefE[a] === 0;
    const cnt = [];
    for (let j = 0; j <= k; j++) cnt.push(new Float64Array(L + 2));
    for (let i = 0; i <= L; i++) cnt[k][i] = noF(i, L) ? 1 : 0;
    for (let j = k - 1; j >= 0; j--) {
      const len = clue[j];
      for (let i = L; i >= 0; i--) {
        let v = 0;
        if (i < L && line[i] !== FILLED) v += cnt[j][i + 1];
        const e = i + len;
        if (e <= L && noE(i, e)) {
          if (j === k - 1) v += cnt[k][e];
          else if (e < L && line[e] !== FILLED) v += cnt[j + 1][e + 1];
        }
        cnt[j][i] = v > CAPN ? CAPN : v;
      }
    }
    if (cnt[0][0] === 0) return null;
    const out = [];
    let j = 0, i = 0;
    while (j < k) {
      const len = clue[j];
      let wEmpty = 0, wBlock = 0;
      if (i < L && line[i] !== FILLED) wEmpty = cnt[j][i + 1];
      const e = i + len;
      if (e <= L && noE(i, e)) {
        if (j === k - 1) wBlock = cnt[k][e];
        else if (e < L && line[e] !== FILLED) wBlock = cnt[j + 1][e + 1];
      }
      const tot = wEmpty + wBlock;
      if (tot === 0) return null;
      if (rand() * tot < wEmpty) i++;
      else { out.push([i, e]); j++; i = e + 1; }
    }
    return out;
  }

  // Probing on grid (changed in place): line solving, then every unknown cell
  // tried both ways. A value that contradicts is ruled out; cells both trials
  // agree on are forced. A pass that forces almost nothing ends probing, so
  // puzzles where probing is weak do not burn the budget on it.
  probe(grid, maxPasses = 10) {
    let passes = 0;
    for (;;) {
      const st = this.propagate(grid, null, null);
      if (st !== 'stuck') return st;
      if (++passes > maxPasses) return 'stuck';
      let unkBefore = 0;
      for (let i = 0; i < grid.length; i++) if (grid[i] === UNKNOWN) unkBefore++;
      let moved = false;
      const N = grid.length;
      for (let cell = 0; cell < N; cell++) {
        if (grid[cell] !== UNKNOWN) continue;
        if (this.work > this.budget) { this.over = true; return 'budget'; }
        const y = (cell / this.W) | 0, x = cell % this.W;
        const gA = grid.slice(); gA[cell] = FILLED;
        const sA = this.propagate(gA, [y], [x]);
        if (this.over) return 'budget';
        if (sA === 'solved') { grid.set(gA); return 'solved'; }
        const chA = this.changed.slice(0, this.changedN);
        const gB = grid.slice(); gB[cell] = EMPTY;
        const sB = this.propagate(gB, [y], [x]);
        if (this.over) return 'budget';
        if (sB === 'solved') { grid.set(gB); return 'solved'; }
        const chB = this.changed.slice(0, this.changedN);
        if (sA === 'contradiction' && sB === 'contradiction') return 'contradiction';
        if (sA === 'contradiction') { grid[cell] = EMPTY; moved = true; continue; }
        if (sB === 'contradiction') { grid[cell] = FILLED; moved = true; continue; }
        // Both trials stuck: cells both changed to the same value are forced.
        let changed = false;
        for (const i of chA) {
          if (grid[i] === UNKNOWN && gA[i] !== UNKNOWN && gA[i] === gB[i]) { grid[i] = gA[i]; changed = true; }
        }
        for (const i of chB) {
          if (grid[i] === UNKNOWN && gA[i] !== UNKNOWN && gA[i] === gB[i]) { grid[i] = gA[i]; changed = true; }
        }
        if (changed) {
          moved = true;
          const st2 = this.propagate(grid, null, null);
          if (st2 !== 'stuck') return st2;
          if (this.over) return 'budget';
        }
      }
      if (!moved) return 'stuck';
      let unkAfter = 0;
      for (let i = 0; i < grid.length; i++) if (grid[i] === UNKNOWN) unkAfter++;
      if (unkBefore - unkAfter < Math.max(10, unkBefore * 0.02)) return 'stuck';
    }
  }

  // Pick the line with the fewest consistent placements (at least 2).
  // Returns { isRow, idx, count } or null when no line has unknowns.
  pickBranchLine(grid) {
    const W = this.W, H = this.H, rows = this.p.rows, cols = this.p.cols;
    const CAP = 4096;
    let best = null;
    const buf = new Int8Array(Math.max(W, H));
    for (let y = 0; y < H; y++) {
      let unk = 0;
      for (let x = 0; x < W; x++) { buf[x] = grid[y * W + x]; if (buf[x] === UNKNOWN) unk++; }
      if (!unk) continue;
      const c = this.countPlacements(buf, W, rows[y], CAP);
      if (c < 2) continue;
      if (!best || c < best.count) { best = { isRow: true, idx: y, count: c }; if (c === 2) break; }
    }
    if (!best || best.count > 2) {
      for (let x = 0; x < W; x++) {
        let unk = 0;
        for (let y = 0; y < H; y++) { buf[y] = grid[y * W + x]; if (buf[y] === UNKNOWN) unk++; }
        if (!unk) continue;
        const c = this.countPlacements(buf, H, cols[x], CAP);
        if (c < 2) continue;
        if (!best || c < best.count) { best = { isRow: false, idx: x, count: c }; if (c === 2) break; }
      }
    }
    return best;
  }

  // Read the chosen branch line's current cells into a fresh array.
  branchLineCells(grid, best) {
    const W = this.W, H = this.H;
    const len = best.isRow ? W : H;
    const line = new Int8Array(len);
    if (best.isRow) for (let x = 0; x < W; x++) line[x] = grid[best.idx * W + x];
    else for (let y = 0; y < H; y++) line[y] = grid[y * W + best.idx];
    return line;
  }

  // Apply one placement of a line to a copy of grid; returns the copy and the
  // dirty lines (the perpendicular ones) for incremental propagation.
  applyPlacement(grid, best, pl) {
    const W = this.W, H = this.H;
    const g = grid.slice();
    const dRows = [], dCols = [];
    if (best.isRow) {
      for (let x = 0; x < W; x++) g[best.idx * W + x] = EMPTY;
      for (const [s, e] of pl) for (let x = s; x < e; x++) g[best.idx * W + x] = FILLED;
      for (let x = 0; x < W; x++) dCols.push(x);
    } else {
      for (let y = 0; y < H; y++) g[y * W + best.idx] = EMPTY;
      for (const [s, e] of pl) for (let y = s; y < e; y++) g[y * W + best.idx] = FILLED;
      for (let y = 0; y < H; y++) dRows.push(y);
    }
    return { grid: g, dirtyRows: dRows, dirtyCols: dCols };
  }

  // Depth-first search: propagate, then branch on the line with the fewest
  // placements, trying each in lexicographic order. Returns the solved grid
  // or null (contradiction everywhere, or the work budget ran out).
  visit(grid, dirtyRows, dirtyCols) {
    if (this.over) return null;
    const st = this.propagate(grid, dirtyRows, dirtyCols);
    if (this.over) return null;
    if (st === 'contradiction') return null;
    if (st === 'solved') return grid;
    const best = this.pickBranchLine(grid);
    if (!best) return null;
    const line = this.branchLineCells(grid, best);
    const clue = best.isRow ? this.p.rows[best.idx] : this.p.cols[best.idx];
    const len = best.isRow ? this.W : this.H;
    for (const pl of this.enumPlacements(line, len, clue)) {
      const next = this.applyPlacement(grid, best, pl);
      const res = this.visit(next.grid, next.dirtyRows, next.dirtyCols);
      if (res) return res;
      if (this.over) return null;
    }
    return null;
  }

  // The same search, but placements are sampled uniformly at random (fixed
  // seed) instead of taken in lexicographic order: a different corner of the
  // search tree, for puzzles the ordered search does not crack.
  visitSampled(grid, rand, tries, dirtyRows, dirtyCols) {
    if (this.over) return null;
    const st = this.propagate(grid, dirtyRows, dirtyCols);
    if (this.over) return null;
    if (st === 'contradiction') return null;
    if (st === 'solved') return grid;
    const best = this.pickBranchLine(grid);
    if (!best) return null;
    const line = this.branchLineCells(grid, best);
    const clue = best.isRow ? this.p.rows[best.idx] : this.p.cols[best.idx];
    const len = best.isRow ? this.W : this.H;
    const seen = new Set();
    for (let t = 0; t < tries; t++) {
      const pl = this.samplePlacement(line, len, clue, rand);
      if (!pl) return null;
      const key = pl.map(([a, b]) => a + '-' + b).join(',');
      if (seen.has(key)) continue;
      seen.add(key);
      const next = this.applyPlacement(grid, best, pl);
      const res = this.visitSampled(next.grid, rand, tries, next.dirtyRows, next.dirtyCols);
      if (res) return res;
      if (this.over) return null;
    }
    return null;
  }

  // Solve one puzzle: probe, then ordered line search, then the randomized
  // fallback. Returns { grid, solved }; grid is always a full grid (unknowns
  // stay UNKNOWN and are written as '.'), so the answer is always in format.
  solve(seed) {
    const grid = new Int8Array(this.W * this.H);
    const st = this.probe(grid, 10);
    if (this.over) return { grid, solved: false };
    if (st === 'solved') return { grid, solved: true };
    if (st === 'contradiction') return { grid, solved: false };
    const res = this.visit(grid, null, null);
    if (res) return { grid: res, solved: true };
    if (this.over) {
      // The ordered search ran out of work: spend a small extra share on the
      // randomized fallback, which explores a different corner of the tree.
      this.extendBudget(SAMPLED_EXTRA_WORK);
      const rand = Solver.rng(seed);
      const res2 = this.visitSampled(grid, rand, SAMPLED_TRIES, null, null);
      if (res2) return { grid: res2, solved: true };
    }
    return { grid, solved: false };
  }
}

function main() {
  const ids = readdirSync(INPUT_DIR).sort();
  // Solve smallest first: cheap puzzles bank their points before the big
  // ones spend their budgets. The order is a pure function of the inputs.
  const jobs = ids.map((id) => {
    const puzzle = readPuzzle(readFileSync(join(INPUT_DIR, id, 'puzzle.txt'), 'utf8'));
    return { id, puzzle, cells: puzzle.width * puzzle.height };
  });
  jobs.sort((a, b) => a.cells - b.cells || (a.id < b.id ? -1 : 1));
  for (const { id, puzzle, cells } of jobs) {
    let grid;
    try {
      const solver = new Solver(puzzle, budgetFor(cells));
      // Fixed seed per instance (from its id): deterministic across runs.
      const seed = 1000003 + parseInt(id.slice(1), 10) * 7919;
      grid = solver.solve(seed).grid;
    } catch {
      // Never let one puzzle kill the run: answer with an empty grid.
      grid = new Int8Array(puzzle.width * puzzle.height);
    }
    mkdirSync(join(OUTPUT_DIR, id), { recursive: true });
    writeFileSync(join(OUTPUT_DIR, id, 'solution.txt'), gridText(puzzle, grid));
  }
}

main();
