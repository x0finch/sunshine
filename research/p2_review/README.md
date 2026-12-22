# Independent review of the frozen P2

Three reviewers worked separately, without seeing each other's results or an opinion on
the portfolio. Their scripts are kept nearly as written (hence `ruff: noqa`): they are
evidence, not code to build on. Every output in `results/` was produced by running them
again from this directory. The conclusion is in `docs/strategies/p2-portfolio.md`.

| Directory | Question | Main outputs |
|---|---|---|
| `rebuild/` | Does an engine written from the rules alone get the same result? | `rebuild_modes.txt` (columns: whole, 2020-22, 2023+), `rebuild_fix_*.txt` |
| `okx/` | Is the cost right, and would the account be liquidated? | `okx_fin2.txt`, `okx_real.txt`, `okx_margin.txt`, `okx_replay.txt`, `okx_fills.csv` |
| `luck/` | How much is fitted or lucky? | `luck_q1.txt` (neighbouring settings), `luck_q2.txt` (walk-forward, deflated Sharpe), `luck_q3.txt` (few trades, bootstrap), `luck_q4.txt` (premium, benchmarks) |

`results/final.txt` is the output of `research/p2_final.py`.

## Running them again

Data goes to `research/.cache/p2_review/<directory>/`, which is not committed; create the
three directories first. The candle cache comes from the steps in
`research/p1p2_replicate.py`. Run each script from its own directory:

    uv run --project ../../.. --with numpy --with orjson python <script>.py

- `rebuild`: `theirs`, `go`, `fetchc`, `modes`; then `theirs_mod listed` (or `past`,
  `dvol`, `listed_extra_dvol`). `fetchc` downloads contracts missing from the cache.
- `okx`: `b0`, `books 0 1` (streams OKX's public daily order books, 327 days, slow),
  `real`, `fin2`, `margin`, `replay`;
  `crash` (downloads three crash days) and `crash_spreads`.
- `luck`: `mk3`, `draws`, `fetch`, `mk3`, `draws`, then `q1` to `q4` and `wide`. `fetch`
  downloads about 3,800 contracts.

The downloads (`crash` included) and `draws`, `mk3`, `wide` were not repeated for this commit; the outputs use
the data the reviewers fetched.
