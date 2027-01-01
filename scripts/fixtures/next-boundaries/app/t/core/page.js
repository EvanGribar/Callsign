import { identify } from "@callsign-dev/runtime";
export const dynamic = "force-dynamic";
export default async function P() { throw identify(new Error("core secret password=hunter2"), "APP-AAAAAAA2"); }
