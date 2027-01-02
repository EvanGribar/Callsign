import { identify } from "@callsign-dev/runtime/next";
export const dynamic = "force-dynamic";
export default async function P() { throw identify(new Error("next secret password=hunter2"), "APP-AAAAAAA3"); }
