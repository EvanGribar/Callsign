"use server";
import { identify } from "@callsign/runtime/next";
export async function fail() {
  throw identify(new Error("action secret token=abc"), "APP-AAAAAAA7");
}
