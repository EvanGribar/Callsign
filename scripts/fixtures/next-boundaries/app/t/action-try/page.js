"use client";
import { useState } from "react";
import { readErrorReport } from "@callsign-dev/runtime/next/client";
import { fail } from "../actions";
export default function P() {
  const [out, setOut] = useState("");
  const go = async () => {
    try {
      await fail();
    } catch (e) {
      setOut(JSON.stringify({ message: e.message, ...readErrorReport(e) }));
    }
  };
  return (
    <>
      <button id="go" onClick={go}>go</button>
      <pre id="info">{out}</pre>
    </>
  );
}
