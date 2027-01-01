"use server";
import { identify } from "@callsign-dev/runtime/next";
export async function fail() {
  throw identify(new Error("action secret token=abc"), "APP-AAAAAAA7");
}
