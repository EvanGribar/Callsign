export class AppError extends Error {
  constructor(message: string, readonly status = 500) {
    super(message);
    this.name = "AppError";
  }
}

export class NotFoundError extends AppError {}

class ValidationError extends TypeError {}

export { ValidationError as InvalidInputError };

export const ConflictError = class extends AppError {};

export class NotAnError {}

export function notFound(what: string) {
  return new NotFoundError(`${what} not found`);
}

export const invalid = (field: string) => new ValidationError(`Invalid ${field}`);

export function maybeError(flag: boolean) {
  if (flag) return new AppError("flagged");
  return null;
}
