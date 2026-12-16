# Real-application pilot: run records

Full stream-json transcripts of the Actual Budget pilot (2026-12-10), copied unmodified from the
machine that ran them. Report: [`../../results/pilot-realworld-2026-12-10.md`](../../results/pilot-realworld-2026-12-10.md).
Protocol: [`../PROTOCOL.md`](../PROTOCOL.md).

- `meta.json`, `runs.jsonl`, `transcripts/<bug>-<group>.jsonl`: the 12 scored runs (groups A control,
  M manual codes, C Callsign). Model `sonnet`, effort `medium`, seed 1, sandbox on, subscription only.
- `attempt1-INVALID/`: the first attempt (7 runs). Invalid because the repository's agent hooks failed
  closed without `jq`; nothing from it is scored. Kept on record.
- `run.log`, `run2.log`: console logs of the two attempts.

Checked before committing: no API keys or tokens (`apiKeySource` is `none` in every run), no personal
paths beyond the sandbox user. Matches for words like "password" are Actual Budget's own source code.
