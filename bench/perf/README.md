# Performance regression gate

`pnpm bench:perf` fails when indexing gets slower or bigger (#629; FR4800 to FR4806).

It builds a fixed corpus in a temporary git repository: the `ts-invoicing`, `cs-orders`, `py-shop` and `syntax-tier` fixtures,
each copied 8 times side by side (TypeScript, C#, Python and the 13 syntax-tier languages; nothing is downloaded). Three times it makes a fresh data directory, runs `proofmesh index --timings` (cold), appends one function to a
TypeScript file and indexes again (one-edit rebuild). Per run it records:

| Metric | What |
|---|---|
| `cold_ms` | wall time of the cold index |
| `edit_ms` | wall time of the one-edit rebuild |
| `peak_mb` | largest total resident memory of the CLI process and everything below it (host and adapters), sampled every 100 ms |
| `cold_disk_mb` | data directory after the cold index |
| `edit_disk_mb` | what the one-edit rebuild added to it |

The median of each is compared with `budgets.json`. More than 15% over budget fails (exit 1) and prints the stage timings of the
median cold run, so the slow stage is named. Faster than budget always passes.

```sh
pnpm build && pnpm bench:perf                      # exit 0 pass, 1 fail, 2 usage, 3 machine too busy
node bench/perf/gate.mjs --out result.json         # also writes every run, the medians and the load
```

## Machine load

A timing taken on a busy machine says nothing about the code. The 1-minute load average is recorded with each run, and the gate
refuses to judge, with exit 3 and `machine too busy` (neither pass nor fail), when it is above 2 times the CPU count at the start,
or at the start or end of any run. `--max-load-per-cpu N` changes the factor, for a baseline you know to be rough. Peak memory and
disk are not load-sensitive, but a busy machine gets no verdict at all so the gate never half-judges.

## Budgets

`budgets.json` holds the budgets and the `measurement` that set them (date, machine, load, medians). Budgets change only in a pull
request that shows a new measurement: run the gate with `--out`, copy the medians and `load1_max` into `measurement`, and set each
budget to the median. A budget is for the machine in `measurement`; on other hardware, take a new baseline first. The first
baseline was taken at a load of 52 to 69 on 18 CPUs; the current one, from 2026-12-03, at a load of 7.3 to 7.8, with the medians in `measurement`.

## Why it is not in `pnpm verify`

It is not part of `pnpm verify`. It takes about two minutes on a heavily loaded machine (three cold indexes through every adapter, three
rebuilds), and verify runs on shared development machines where it would too often answer exit 3. A gate that blocks verify on load, or fails it on noise, trains people to ignore it. Run it nightly on the reference
machine, and before merging a change to the indexer, an adapter or storage; exit 3 means run it again later.
