import { identify } from "@callsign/runtime";

export class UserNotFound extends Error {}
export function findUser(id: string) {
  throw identify(new UserNotFound("No such user: " + id), "APP-EB12CB55");
}
export function rethrow(fn: () => void) {
  try {
    fn();
  } catch (err) {
    throw err;
  }
}
