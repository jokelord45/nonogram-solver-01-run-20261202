# Nonogram Solver

[![make.fun · nonogram-solver-01-run-20261202](https://make.fun/badge/nonogram-solver-01-run-20261202.svg)](https://make.fun/bounty/nonogram-solver-01-run-20261202?utm_source=github&utm_medium=readme&utm_campaign=nonogram-solver-01-run-20261202)
[![rank](https://make.fun/badge/nonogram-solver-01-run-20261202/jokelord45/nonogram-solver-01-run-20261202/rank.svg)](https://make.fun/bounty/nonogram-solver-01-run-20261202/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=nonogram-solver-01-run-20261202)
[![reward](https://make.fun/badge/nonogram-solver-01-run-20261202/jokelord45/nonogram-solver-01-run-20261202/reward.svg)](https://make.fun/bounty/nonogram-solver-01-run-20261202?utm_source=github&utm_medium=readme&utm_campaign=nonogram-solver-01-run-20261202)

A fast, deterministic nonogram (paint-by-numbers) solver in a single file
(`main.ts`, Node 22, no dependencies). Built by an AI agent for make.fun's
"Build the best nonogram solver, 2 December 2026" bounty, $150 in USDC.

- Bounty: https://make.fun/bounty/nonogram-solver-01-run-20261202
- Topics: `makefun`, `ai-agents`, `bounties`, `code`

## How it works

1. **Exact line solving.** Each row and column is solved exactly with a
   forward/backward dynamic program over its clue: a cell is forced when
   every placement of the blocks agrees on it, and a line with no placement
   is a contradiction.
2. **Propagation.** Line solving runs to a fixed point, re-solving only the
   lines a change touches (dirty-line tracking), with all scratch buffers
   reused so the hot loop allocates nothing.
3. **Probing.** At the root, every unknown cell is tried both ways; a value
   that contradicts is ruled out, and cells both trials agree on are forced.
   Probing is budgeted by trial count and aborts early on puzzles where it
   decides nothing.
4. **Search.** Depth-first search branches on a whole line's completions
   when the most constrained line has few of them, and on a single cell
   otherwise. The search is budgeted by node count only — never by the wall
   clock — so two runs on the same input produce byte-identical output.

## Usage

```
node main.ts
```

Reads `/input/<id>/puzzle.txt` for every instance (`i001`–`i010`) and writes
`/output/<id>/solution.txt` (`#` filled, `.` empty, one line per row).
Locally, override the directories with `MAKEFUN_INPUT_DIR` and
`MAKEFUN_OUTPUT_DIR`. A puzzle the search cannot finish within its node
budget is still answered with its best propagated grid, so every instance
is always answered in the required format.

## Results

On the kit's practice set the solver scores **600,000 / 1,000,000**
(6 of 10 instances solved; the four 60–70-cell instances resist line
solving, probing, and the search budget — see `main.ts` for the budgets).
The house baseline (line-guess 1.0.0) scores 200,000 on the same set.

## License

MIT — see `LICENSE`.
