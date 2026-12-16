# Real-application debugging pilot

Protocol: [PROTOCOL.md](PROTOCOL.md). Pool and selection: [candidates.json](candidates.json), [screening.md](screening.md). Bugs: [bugs.json](bugs.json).

```
git clone --filter=blob:none https://github.com/actualbudget/actual.git ~/actual
node benchmark/realworld/cli.mjs prepare  --actual ~/actual --root /tmp/rw     # about 7 min per bug: installs dependencies
node benchmark/realworld/cli.mjs validate --root /tmp/rw --actual ~/actual     # model-free checks
node benchmark/realworld/cli.mjs run --root /tmp/rw --out ~/rw-results --model sonnet --sandbox --subscription-only
```

`run` needs a signed-in Claude Code (subscription only) and writes one complete stream-json transcript per run. Keep `--root` outside your home directory when using `--sandbox`.
