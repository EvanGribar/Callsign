// Shared by the repro tests: prints what a person would see in the application's logs.
export function capture(lines: string[]) {
  // eslint-disable-next-line no-console
  process.stdout.write('\n@@CAPTURE@@' + JSON.stringify(lines) + '@@END@@\n');
}
export function describeError(e: any): string[] {
  const out = [`${e?.name ?? 'Error'}: ${e?.message ?? String(e)}`];
  // Shown the way a structured logger or error reporter that includes the error's identifier would print it.
  const id = e?.code ?? (e ? e[Symbol.for('callsign.code')] : undefined);
  if (id !== undefined) out.push(`  code: ${id}`);
  if (e?.reason !== undefined) out.push(`  reason: ${e.reason}`);
  for (const l of String(e?.stack ?? '').split('\n').slice(1)) out.push(l);
  return out;
}
