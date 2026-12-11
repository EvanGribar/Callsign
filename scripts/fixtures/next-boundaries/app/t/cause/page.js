import { identify } from "@callsign/runtime";
import { withExposedErrorCode } from "@callsign/runtime/next";
export const dynamic = "force-dynamic";
export default async function P() { await withExposedErrorCode(async () => { throw new Error("wrapper secret", { cause: identify(new Error("inner secret password=hunter2"), "APP-AAAAAAA4") }); }); }
