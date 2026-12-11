// Shared helpers for task scenarios and hidden acceptance tests.
// Written into a workspace only for grading, never while an agent is working.
import assert from "node:assert/strict";
import { handleRequest, type Response } from "../src/app.ts";
import { clock } from "../src/clock.ts";
import { resetStore } from "../src/db.ts";

export { assert, clock, handleRequest };

export const MASTERCARD = { number: "5555555555554444", expMonth: 12, expYear: 2030 };
export const VISA = { number: "4242424242424242", expMonth: 12, expYear: 2030 };

export const ADDRESS = {
  US: { name: "Alice Ng", line1: "350 5th Ave", city: "New York", postalCode: "10001", country: "US", region: "US-NY" },
  DE: { name: "Bob Bauer", line1: "Unter den Linden 1", city: "Berlin", postalCode: "10117", country: "DE" },
  GB: { name: "Dan Hale", line1: "10 Downing St", city: "London", postalCode: "SW1A 2AA", country: "GB" },
  CA: { name: "Erin Roy", line1: "290 Bremner Blvd", city: "Toronto", postalCode: "M5V 3L9", country: "CA", region: "CA-ON" },
};

export function reset(): void {
  resetStore();
  clock.now = () => Date.now();
}

export function call(method: "GET" | "POST", path: string, token?: string, body?: unknown): Response {
  return handleRequest({ method, path, headers: token ? { authorization: `Bearer ${token}` } : {}, body });
}

export function ok(res: Response): any {
  assert.equal(res.status, 200, `expected 200, got ${res.status}: ${JSON.stringify(res.body)}`);
  return res.body;
}

/** Places an order and returns its id; fails the test if checkout fails. */
export function placeOrder(token: string, body: Record<string, unknown>): string {
  return ok(call("POST", "/api/checkout", token, { card: MASTERCARD, ...body })).id;
}
