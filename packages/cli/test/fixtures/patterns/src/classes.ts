import { AppError, ConflictError, InvalidInputError, NotAnError, NotFoundError } from "./lib/errors";
import { AppError as Aliased } from "./lib";
import { HttpError } from "some-package";

class LocalError extends AppError {}

export function load(id: string) {
  if (!id) throw new AppError("Missing id"); // site
  if (id === "0") throw new NotFoundError("No such item"); // site
  if (id === "1") throw new InvalidInputError("Bad id"); // site
  if (id === "2") throw new ConflictError("Conflict"); // site
  if (id === "3") throw new LocalError("Local"); // site
  if (id === "4") throw new Aliased("Through a barrel"); // site
  if (id === "5") throw new HttpError(404); // ambiguous
  if (id === "6") throw new NotAnError(); // ambiguous
  return id;
}
