import { createIncidentId } from "@callsign-dev/runtime";

/**
 * The message a shopper sees when something fails on our side: plain words, the failure's stable
 * code (the same every time this failure happens) and a reference for this one occurrence.
 *
 * The log line carries the identifiers and the kind of failure, and nothing from the error itself:
 * an error's message, query or cause can hold tokens, addresses or personal data. Send the error
 * to your error tracker (which scrubs data and restricts access), not to the console, and use the
 * reference above to find it there.
 */
export function reportFailure(message: string, code: string, error: unknown): string {
  const incidentId = createIncidentId();
  const kind = error instanceof Error ? error.name : typeof error;
  console.error(`[callsign] ${code} incident=${incidentId} kind=${kind}`);
  return `${message} (code ${code}, ref ${incidentId})`;
}
