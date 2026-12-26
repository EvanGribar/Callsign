import { identify } from "@callsign/runtime";

export class UserNotFound extends Error {}
export function findUser(id: string) {
  throw identify(new UserNotFound("No such user: " + id), "APP-A20CC87F");
}
export function rethrow(fn: () => void) {
  try {
    fn();
  } catch (err) {
    throw err;
  }
}
