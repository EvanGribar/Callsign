import { NotFoundError } from "./lib/errors";

export function find(id: string): Promise<string> {
  if (!id) return Promise.reject(new TypeError("id is required")); // site
  return new Promise((resolve, reject) => {
    if (id === "missing") reject(new NotFoundError(`No item ${id}`)); // site
    else resolve(id);
  });
}

export function legacy(id: string) {
  return new Promise(function (ok, fail) {
    setTimeout(() => fail(new Error("timeout")), 10); // site
    ok(id);
  });
}

export async function passthrough(err: unknown) {
  await Promise.reject(err);
}
