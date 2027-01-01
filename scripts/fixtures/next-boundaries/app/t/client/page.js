"use client";
import { useState } from "react";
import { identify } from "@callsign-dev/runtime";
export default function P() {
  const [x, setX] = useState(false);
  if (x) throw identify(new Error("client secret"), "APP-AAAAAAA8");
  return <button id="go" onClick={() => setX(true)}>go</button>;
}
