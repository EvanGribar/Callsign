"use client";
import { readErrorReport } from "@callsign/runtime/next/client";

export default function Boundary({ error }) {
  return <pre id="info">{JSON.stringify({ message: error.message, ...readErrorReport(error) })}</pre>;
}
