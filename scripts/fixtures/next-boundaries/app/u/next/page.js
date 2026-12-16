import { identify } from "@callsign/runtime/next";
export const dynamic = "force-dynamic";
export default async function P() {
  throw identify(new Error("default page secret password=hunter2"), "APP-AAAAAAA6");
}
