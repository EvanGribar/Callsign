/**
 * Error classes and factories exported by common packages.
 *
 * Callsign does not read `node_modules`, so it cannot prove what a package export
 * is. These are exports whose documented behavior is to construct a new error
 * object on every call (`new X(...)` for classes, `f(...)` for factories). A
 * project can add its own packages with `packageErrors` in callsign.config.json.
 *
 * Names are export paths: `NotFound` is a named export, `default` the default
 * export, and `default.NotFound` a property of it (`createError.NotFound`). A
 * namespace import or CommonJS `require` reaches the same names without the
 * `default.` prefix (`Boom.notFound`).
 */

export interface PackageError {
  type: "class" | "factory";
  /** Registry kind: the class name, or what a factory creates (null when unknown). */
  kind: string | null;
}

/** Module specifier -> export path -> what it is. */
export type PackageErrors = Map<string, Map<string, PackageError>>;

export interface PackageErrorConfig {
  classes?: string[];
  factories?: string[];
}

const HTTP_ERRORS = [
  "BadRequest", "Unauthorized", "PaymentRequired", "Forbidden", "NotFound", "MethodNotAllowed", "NotAcceptable",
  "ProxyAuthenticationRequired", "RequestTimeout", "Conflict", "Gone", "LengthRequired", "PreconditionFailed",
  "PayloadTooLarge", "URITooLong", "UnsupportedMediaType", "RangeNotSatisfiable", "ExpectationFailed", "ImATeapot",
  "MisdirectedRequest", "UnprocessableEntity", "Locked", "FailedDependency", "TooEarly", "UpgradeRequired",
  "PreconditionRequired", "TooManyRequests", "RequestHeaderFieldsTooLarge", "UnavailableForLegalReasons",
  "InternalServerError", "NotImplemented", "BadGateway", "ServiceUnavailable", "GatewayTimeout",
  "HTTPVersionNotSupported", "VariantAlsoNegotiates", "InsufficientStorage", "LoopDetected", "BandwidthLimitExceeded",
  "NotExtended", "NetworkAuthenticationRequired",
];

const NEST_EXCEPTIONS = [
  "HttpException", "BadRequestException", "UnauthorizedException", "NotFoundException", "ForbiddenException",
  "NotAcceptableException", "RequestTimeoutException", "ConflictException", "GoneException",
  "HttpVersionNotSupportedException", "PayloadTooLargeException", "UnsupportedMediaTypeException",
  "UnprocessableEntityException", "InternalServerErrorException", "NotImplementedException", "ImATeapotException",
  "MethodNotAllowedException", "BadGatewayException", "ServiceUnavailableException", "GatewayTimeoutException",
  "PreconditionFailedException", "MisdirectedException", "IntrinsicException",
];

const BOOM_FACTORIES = [
  "badRequest", "unauthorized", "paymentRequired", "forbidden", "notFound", "methodNotAllowed", "notAcceptable",
  "proxyAuthRequired", "clientTimeout", "conflict", "resourceGone", "lengthRequired", "preconditionFailed",
  "entityTooLarge", "uriTooLong", "unsupportedMediaType", "rangeNotSatisfiable", "expectationFailed", "teapot",
  "badData", "locked", "failedDependency", "tooEarly", "preconditionRequired", "tooManyRequests", "illegal",
  "internal", "badImplementation", "notImplemented", "badGateway", "serverUnavailable", "gatewayTimeout",
];

/** Built in: `[module, classes, factories]`. A factory entry is `[name, kind]`. */
const BUILT_IN: [string, string[], [string, string | null][]][] = [
  // createError(404, "msg") and new createError.NotFound()
  ["http-errors", [...HTTP_ERRORS, ...HTTP_ERRORS.map((n) => `default.${n}`)], [["default", "HttpError"]]],
  ["@nestjs/common", NEST_EXCEPTIONS, []],
  ["@trpc/server", ["TRPCError"], []],
  ["hono/http-exception", ["HTTPException"], []],
  ["@hapi/boom", ["Boom", "default.Boom"], [...BOOM_FACTORIES, ...BOOM_FACTORIES.map((n) => `default.${n}`)].map((n) => [n, "Boom"])],
  ["@orpc/server", ["ORPCError"], []],
  ["@orpc/client", ["ORPCError"], []],
  ["graphql", ["GraphQLError"], []],
  ["axios", ["AxiosError", "default.AxiosError"], []],
  ["h3", ["H3Error"], [["createError", "H3Error"]]],
];

/** The built-in table, plus the project's `packageErrors` (which can add names, never remove them). */
export function packageErrors(extra: Record<string, PackageErrorConfig> = {}): PackageErrors {
  const table: PackageErrors = new Map();
  const add = (module: string, name: string, entry: PackageError) => {
    if (!table.has(module)) table.set(module, new Map());
    table.get(module)!.set(name, entry);
  };
  const lastSegment = (name: string) => name.slice(name.lastIndexOf(".") + 1);
  for (const [module, classes, factories] of BUILT_IN) {
    for (const c of classes) add(module, c, { type: "class", kind: lastSegment(c) });
    for (const [f, kind] of factories) add(module, f, { type: "factory", kind });
  }
  for (const [module, cfg] of Object.entries(extra)) {
    for (const c of cfg.classes ?? []) add(module, c, { type: "class", kind: lastSegment(c) });
    for (const f of cfg.factories ?? []) add(module, f, { type: "factory", kind: null });
  }
  return table;
}
