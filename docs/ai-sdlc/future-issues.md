# Actionable Future Ideas (Non-SDLC / Optional)

Both earlier optional ideas have shipped, so none are open:

1. **Document `callsign context` & `callsign diff --markdown` for third-party CI and agent workflows** — shipped in #172. See [Investigate an error and summarize a pull request](../agents.md#investigate-an-error-and-summarize-a-pull-request).
2. **Targeted runtime bundle-size or CLI scan-speed benchmarks** — shipped in #295. The harnesses live in [`benchmark/runtime`](../../benchmark/runtime/README.md) and [`benchmark/cli-scale`](../../benchmark/cli-scale/README.md).

New optional ideas are welcome if they keep callsign's constraints: no bundling of an AI agent, workflow runner, or orchestration framework inside `@callsign-dev/cli` or `@callsign-dev/runtime`, and no inference credentials or paid services in required CI.
