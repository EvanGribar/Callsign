import { identify } from "@callsign/runtime";

export class UserNotFound extends Error {}
export function findUser(id: string) {
  throw identify(new UserNotFound("No such user: " + id), "APP-D2CA9905");
}
export function rethrow(fn: () => void) {
  try {
    fn();
  } catch (err) {
    throw err;
  }
}
