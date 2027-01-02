"use client";
import { readErrorReport } from "@callsign-dev/runtime/next/client";

export default function Boundary({ error }) {
  return <pre id="info">{JSON.stringify({ message: error.message, ...readErrorReport(error) })}</pre>;
}
