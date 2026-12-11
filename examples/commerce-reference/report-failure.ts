import { createIncidentId } from "@callsign/runtime";

/**
 * The message a shopper sees when something fails on our side: plain words, the failure's stable
 * code (the same every time this failure happens) and a reference for this one occurrence. The
 * error itself goes to the server log with both ids and is never part of the message.
 */
export function reportFailure(message: string, code: string, error: unknown): string {
  const incidentId = createIncidentId();
  console.error(`[callsign] ${code} incident=${incidentId}`, error);
  return `${message} (code ${code}, ref ${incidentId})`;
}
