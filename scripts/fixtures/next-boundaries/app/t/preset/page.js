import { identify } from "@callsign-dev/runtime/next";
export const dynamic = "force-dynamic";
export default async function P() { throw identify(Object.assign(new Error("preset secret"), { digest: "CUSTOM-DIGEST" }), "APP-AAAAAAA5"); }
