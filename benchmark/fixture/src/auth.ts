import { clock } from "./clock.ts";
import { getUser, sessions, type Role, type User } from "./db.ts";
import { identify } from "@resolve-errors/runtime";

const ROLE_RANK: Record<Role, number> = { customer: 0, support: 1, admin: 2 };

export function authenticate(headers: Record<string, string | undefined>, now = clock.now()): User {
  const header = headers["authorization"] ?? headers["Authorization"];
  if (!header || !header.startsWith("Bearer ")) {
    throw identify(new Error("Missing credentials"), "SHOP-B3A4AF63");
  }
  const token = header.slice("Bearer ".length).trim();
  const session = sessions.get(token);
  const expiresAtMs = session && session.expiresAt < 1e12 ? session.expiresAt * 1000 : session?.expiresAt;
  if (!session || expiresAtMs === undefined || expiresAtMs <= now) {
    throw identify(new Error("Session expired"), "SHOP-904AB25D");
  }
  return getUser(session.userId);
}

/** Allows `role` and every role ranked above it. */
export function requireRole(user: User, role: Role): void {
  if (ROLE_RANK[user.role] < ROLE_RANK[role]) {
    throw identify(new Error("Insufficient permissions"), "SHOP-0E547902");
  }
}
