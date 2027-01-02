import { identify } from "@callsign-dev/runtime";
import { withExposedErrorCode } from "@callsign-dev/runtime/next";
export const dynamic = "force-dynamic";
export default async function P() { await withExposedErrorCode(async () => { throw new Error("wrapper secret", { cause: identify(new Error("inner secret password=hunter2"), "APP-AAAAAAA4") }); }); }
