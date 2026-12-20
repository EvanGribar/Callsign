<?php

/**
 * Callsign runtime for PHP: carries Callsign error codes on exceptions.
 *
 * `callsign generate` rewrites `throw new OrderNotFound($id);` as
 * `throw \Callsign\identify(new OrderNotFound($id), 'APP-8F29C2A1');`. identify() returns the very
 * same exception, so the program behaves exactly as before. The code is kept in a WeakMap keyed
 * by the exception object: the exception's class, message, trace, previous exception and
 * __toString() are unchanged, and nothing keeps the exception alive.
 *
 * Requires PHP 8.0 or later. No dependencies; no function here throws.
 */

declare(strict_types=1);

namespace Callsign;

/** The one name the code goes under in logs, spans, tags and event properties. */
const CODE_ATTRIBUTE = 'callsign.code';

/** Content type of an RFC 9457 problem details response. */
const PROBLEM_CONTENT_TYPE = 'application/problem+json';

/** @internal */
final class Codes
{
    private static ?\WeakMap $map = null;

    public static function map(): \WeakMap
    {
        return self::$map ??= new \WeakMap();
    }
}

/**
 * Attach a Callsign code to $error and return the same object. Never throws; anything that is not
 * an exception or an empty $code is returned unchanged, and an exception that already has a code
 * keeps the first one.
 *
 * @template T
 * @param T $error
 * @return T
 */
function identify(mixed $error, string $code): mixed
{
    if ($error instanceof \Throwable && $code !== '') {
        $map = Codes::map();
        if (!isset($map[$error])) {
            $map[$error] = $code;
        }
    }
    return $error;
}

/** The code attached directly to $error, or null. Never invents one. */
function get_error_code(mixed $error): ?string
{
    if (!$error instanceof \Throwable) {
        return null;
    }
    $map = Codes::map();
    $code = $map[$error] ?? null;
    return ($code === null || $code === '') ? null : $code;
}

/** True when $error carries a code. */
function is_identified(mixed $error): bool
{
    return get_error_code($error) !== null;
}

/**
 * Like get_error_code(), but also follows getPrevious(), where registered exceptions get wrapped
 * (`new ServiceException('...', 0, $e)`). Stops after 10 links and on cycles.
 */
function find_error_code(mixed $error): ?string
{
    $seen = [];
    for ($depth = 0; $error instanceof \Throwable && $depth <= 10; $depth++) {
        $id = spl_object_id($error);
        if (isset($seen[$id])) {
            return null;
        }
        $seen[$id] = true;
        $code = get_error_code($error);
        if ($code !== null) {
            return $code;
        }
        $error = $error->getPrevious();
    }
    return null;
}

/** An id for one occurrence of an error: 10 time + 10 random Crockford base32 characters. */
function create_incident_id(?int $nowMillis = null): string
{
    $alphabet = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
    $t = max(0, $nowMillis ?? (int) floor(microtime(true) * 1000));
    $head = '';
    for ($i = 0; $i < 10; $i++) {
        $head = $alphabet[$t % 32] . $head;
        $t = intdiv($t, 32);
    }
    $tail = '';
    foreach (str_split(random_bytes(10)) as $byte) {
        $tail .= $alphabet[ord($byte) % 32];
    }
    return $head . $tail;
}

const TITLES = [
    400 => 'Bad Request', 401 => 'Unauthorized', 403 => 'Forbidden', 404 => 'Not Found',
    405 => 'Method Not Allowed', 409 => 'Conflict', 410 => 'Gone', 413 => 'Content Too Large',
    415 => 'Unsupported Media Type', 422 => 'Unprocessable Content', 429 => 'Too Many Requests',
    500 => 'Internal Server Error', 501 => 'Not Implemented', 502 => 'Bad Gateway',
    503 => 'Service Unavailable', 504 => 'Gateway Timeout',
];

/**
 * An RFC 9457 problem details body for $error, safe to send to a client: status, a generic title,
 * the code (only when the exception has one) and a new incident id. The message and trace are
 * never included. Send it with `header('Content-Type: ' . \Callsign\PROBLEM_CONTENT_TYPE)`.
 *
 * @return array<string, mixed>
 */
function problem_details(mixed $error, int $status = 500): array
{
    if ($status < 400 || $status > 599) {
        $status = 500;
    }
    $body = ['type' => 'about:blank', 'title' => TITLES[$status] ?? 'Error', 'status' => $status];
    $code = find_error_code($error);
    if ($code !== null) {
        $body['code'] = $code;
    }
    $body['incidentId'] = create_incident_id();
    return $body;
}

/**
 * ['callsign.code' => code] for a log context, span or event, or []. With Monolog:
 * `$logger->error('failed', \Callsign\attributes($e) + ['exception' => $e])`.
 *
 * @return array<string, string>
 */
function attributes(mixed $error): array
{
    $code = find_error_code($error);
    return $code === null ? [] : [CODE_ATTRIBUTE => $code];
}
