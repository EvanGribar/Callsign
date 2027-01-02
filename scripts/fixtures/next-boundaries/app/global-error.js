"use client";
import { readErrorReport } from "@callsign-dev/runtime/next/client";

export default function GlobalError({ error }) {
  return (
    <html lang="en">
      <body>
        <pre id="info">{JSON.stringify({ message: error.message, ...readErrorReport(error) })}</pre>
      </body>
    </html>
  );
}
