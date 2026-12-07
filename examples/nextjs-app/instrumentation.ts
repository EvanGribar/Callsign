import { createOnRequestError } from "@resolve-errors/runtime/next";

// Logs "[resolve] SHOP-XXXXXXXX digest=... GET /path" for every server error,
// so a reference shown to a user can be traced in your existing logs.
export const onRequestError = createOnRequestError();
