import { identify } from "@callsign/runtime";

export class UserNotFound extends Error {}
export function findUser(id: string) {
  throw identify(new UserNotFound("No such user: " + id), "APP-6D088A40");
}
export function rethrow(fn: () => void) {
  try {
    fn();
  } catch (err) {
    throw err;
  }
}
