import { identify } from "@callsign/runtime";
export const dynamic = "force-dynamic";
export default async function P() { throw identify(new Error("core secret password=hunter2"), "APP-AAAAAAA2"); }
