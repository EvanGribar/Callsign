import { identify } from "@callsign/runtime/next";
export const dynamic = "force-dynamic";
export default async function P() { throw identify(new Error("badcode secret"), "not a code"); }
