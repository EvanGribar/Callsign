/**
 * Error classes and factories exported by common packages.
 *
 * Callsign does not read `node_modules`, so it cannot prove what a package export
 * is. These are exports whose documented behavior is to construct a new error
 * object on every call (`new X(...)` for classes, `f(...)` for factories). A
 * project can add its own packages with `packageErrors` in callsign.config.json.
 *
 * A class factory is a function that returns a new error class (`const NotFound =
 * createError("NOT_FOUND", "Not found")`, then `new NotFound()`), as in
 * @fastify/error. The class it returns gets the name it is stored under as its kind.
 *
 * Names are export paths: `NotFound` is a named export, `default` the default
 * export, and `default.NotFound` a property of it (`createError.NotFound`). A
 * namespace import or CommonJS `require` reaches the same names without the
 * `default.` prefix (`Boom.notFound`).
 */

export interface PackageError {
  type: "class" | "factory" | "class-factory";
  /** Registry kind: the class name, or what a factory creates (null when unknown). Unused for class factories. */
  kind: string | null;
  /** Class factories only: the classes it returns also create a new error when called without `new`. */
  callable?: boolean;
}

/** Module specifier -> export path -> what it is. */
export type PackageErrors = Map<string, Map<string, PackageError>>;

export interface PackageErrorConfig {
  classes?: string[];
  factories?: string[];
  /** Functions that return a new error class (used with `new`). */
  classFactories?: string[];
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

// restify-errors: documented in its httpErrors source; every one is `new XError(...)`.
const RESTIFY_ERRORS = [
  "BadRequest", "Unauthorized", "PaymentRequired", "Forbidden", "NotFound", "MethodNotAllowed", "NotAcceptable",
  "ProxyAuthenticationRequired", "RequestTimeout", "Conflict", "Gone", "LengthRequired", "PreconditionFailed",
  "RequestEntityTooLarge", "UnsupportedMediaType", "ExpectationFailed", "ImATeapot", "UnprocessableEntity", "Locked",
  "FailedDependency", "UpgradeRequired", "PreconditionRequired", "TooManyRequests", "RequestHeaderFieldsTooLarge",
  "InternalServer", "NotImplemented", "BadGateway", "ServiceUnavailable", "GatewayTimeout", "HttpVersionNotSupported",
  "VariantAlsoNegotiates", "InsufficientStorage", "BandwidthLimitExceeded", "NotExtended", "NetworkAuthenticationRequired",
].map((n) => `${n}Error`);

// @feathersjs/errors: `new NotFound(...)`; the Feathers classes do not end in "Error".
const FEATHERS_ERRORS = [
  "FeathersError", "BadRequest", "NotAuthenticated", "PaymentError", "Forbidden", "NotFound", "MethodNotAllowed",
  "NotAcceptable", "Timeout", "Conflict", "Gone", "LengthRequired", "Unprocessable", "TooManyRequests", "GeneralError",
  "NotImplemented", "BadGateway", "Unavailable",
];

const APOLLO_ERRORS = [
  "ApolloError", "SyntaxError", "ValidationError", "AuthenticationError", "ForbiddenError",
  "PersistedQueryNotFoundError", "PersistedQueryNotSupportedError", "UserInputError",
];

const VERROR_CLASSES = ["VError", "WError", "SError", "MultiError"];

/**
 * Built in: `[module, classes, factories]`. A factory entry is `[name, kind]`; a class
 * entry is its name, or `[name, kind]` when the name is not the class name (`default`).
 */
const BUILT_IN: [string, (string | [string, string])[], [string, string | null][]][] = [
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
  // module.exports = VError; VError.WError = WError; ...
  ["verror", [["default", "VError"], ...VERROR_CLASSES.flatMap((n) => [n, `default.${n}`])], []],
  ["ts-custom-error", ["CustomError"], []],
  // module.exports.FastifyError: the generic class built by createError() itself.
  ["@fastify/error", ["FastifyError", "default.FastifyError"], []],
  // `new ZodError(issues)`; also `z.ZodError` through a namespace import.
  ["zod", ["ZodError"], []],
  ["zod/v3", ["ZodError"], []],
  ["zod/v4", ["ZodError"], []],
  ["restify-errors", RESTIFY_ERRORS, []],
  ["@feathersjs/errors", FEATHERS_ERRORS, []],
  ["apollo-server-errors", APOLLO_ERRORS, []],
];

/**
 * Built-in class factories: `[module, export paths, callable]`. `callable` when the
 * returned class also creates a new error without `new` (checked in each package's source).
 */
const BUILT_IN_CLASS_FACTORIES: [string, string[], boolean][] = [
  // createError(code, message, statusCode?, Base?): its FastifyError does `if (!new.target) return new FastifyError(...)`.
  ["@fastify/error", ["default", "createError"], true],
  // customErrorFactory(fn, parent?): its constructor does `if (!(this instanceof CustomError)) return new CustomError(...)`
  // and calls `fn` with apply(), so `fn` cannot replace the new error.
  ["ts-custom-error", ["customErrorFactory"], true],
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
    for (const c of classes) {
      if (typeof c === "string") add(module, c, { type: "class", kind: lastSegment(c) });
      else add(module, c[0], { type: "class", kind: c[1] });
    }
    for (const [f, kind] of factories) add(module, f, { type: "factory", kind });
  }
  for (const [module, names, callable] of BUILT_IN_CLASS_FACTORIES) {
    for (const n of names) add(module, n, { type: "class-factory", kind: null, callable });
  }
  for (const [module, cfg] of Object.entries(extra)) {
    for (const c of cfg.classes ?? []) add(module, c, { type: "class", kind: c === "default" ? null : lastSegment(c) });
    for (const f of cfg.factories ?? []) add(module, f, { type: "factory", kind: null });
    // Without the package's source, a call without `new` is not trusted to create an error.
    for (const f of cfg.classFactories ?? []) add(module, f, { type: "class-factory", kind: null, callable: false });
  }
  return table;
}
