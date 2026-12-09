Machine: Intel(R) Xeon(R) Processor @ 2.30GHz x4, 16 GB RAM, Node 22.23.5, linux. Each timing is the median of up to 3 runs; memory is the peak resident set of the CLI process.

### single project: 950 error locations in 100 files

| Step | Time | Peak memory | µs per location |
|---|---:|---:|---:|
| scan | 392 ms | 106 MB | 412 |
| generate (first run: assign every code) | 568 ms | 113 MB | 598 |
| check (everything coded) | 480 ms | 105 MB | 505 |
| generate (nothing to do) | 381 ms | 106 MB | 401 |
| check --changed (nothing changed) | 349 ms | 105 MB | 368 |
| check --changed (1% of files edited) | 420 ms | 106 MB | 442 |
| check (1% of files edited) | 328 ms | 106 MB | 345 |
| generate (reconcile 1% edited) | 340 ms | 105 MB | 358 |

### monorepo, 5 packages: 950 error locations in 100 files

| Step | Time | Peak memory | µs per location |
|---|---:|---:|---:|
| scan | 301 ms | 102 MB | 317 |
| generate (first run: assign every code) | 432 ms | 103 MB | 455 |
| check (everything coded) | 323 ms | 102 MB | 340 |
| check --changed (nothing changed) | 424 ms | 100 MB | 446 |

### single project: 9,500 error locations in 1,000 files

| Step | Time | Peak memory | µs per location |
|---|---:|---:|---:|
| scan | 1.39 s | 221 MB | 146 |
| generate (first run: assign every code) | 2.25 s | 323 MB | 237 |
| check (everything coded) | 1.24 s | 218 MB | 130 |
| generate (nothing to do) | 1.28 s | 232 MB | 135 |
| check --changed (nothing changed) | 1.24 s | 218 MB | 131 |
| check --changed (1% of files edited) | 1.47 s | 217 MB | 155 |
| check (1% of files edited) | 1.27 s | 217 MB | 134 |
| generate (reconcile 1% edited) | 1.93 s | 231 MB | 203 |

### monorepo, 10 packages: 9,500 error locations in 1,000 files

| Step | Time | Peak memory | µs per location |
|---|---:|---:|---:|
| scan | 1.15 s | 194 MB | 121 |
| generate (first run: assign every code) | 2.69 s | 226 MB | 283 |
| check (everything coded) | 1.19 s | 165 MB | 125 |
| check --changed (nothing changed) | 1.44 s | 165 MB | 152 |

### single project: 95,000 error locations in 10,000 files

| Step | Time | Peak memory | µs per location |
|---|---:|---:|---:|
| scan | 9.39 s | 1356 MB | 99 |
| generate (first run: assign every code) | 24.5 s | 2475 MB | 258 |
| check (everything coded) | 10.7 s | 1359 MB | 113 |
| generate (nothing to do) | 10.2 s | 1443 MB | 107 |
| check --changed (nothing changed) | 11.4 s | 1346 MB | 121 |
| check --changed (1% of files edited) | 10.4 s | 1344 MB | 110 |
| check (1% of files edited) | 10.4 s | 1337 MB | 109 |
| generate (reconcile 1% edited) | 13.1 s | 1457 MB | 137 |

### monorepo, 100 packages: 95,000 error locations in 10,000 files

| Step | Time | Peak memory | µs per location |
|---|---:|---:|---:|
| scan | 8.96 s | 696 MB | 94 |
| generate (first run: assign every code) | 20.6 s | 529 MB | 216 |
| check (everything coded) | 10.6 s | 210 MB | 112 |
| check --changed (nothing changed) | 12.5 s | 210 MB | 131 |

