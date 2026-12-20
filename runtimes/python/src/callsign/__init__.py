"""Callsign runtime for Python.

Carries Callsign error codes on exception objects. ``callsign generate`` rewrites

    raise ValueError("Order not found")

as

    raise identify(ValueError("Order not found"), "APP-8F29C2A1")

``identify`` returns the very same exception, so the program behaves exactly as before. The code
is stored in the exception's own ``__callsign_code__`` attribute: it never changes the exception's
type, args, ``str()``, ``repr()``, traceback, ``__cause__`` or ``__context__``, and because it
lives in the instance it survives pickling, so a code still reaches a log written by another
process (multiprocessing, Celery, RQ).

No dependencies. Every function here is safe to call anywhere: none of them raises.
"""

from __future__ import annotations

import os
import time
from collections import deque
from typing import Any, Deque, Dict, Optional, Tuple, TypeVar

__all__ = [
    "identify",
    "get_error_code",
    "find_error_code",
    "is_identified",
    "create_incident_id",
    "problem_details",
    "error_attributes",
    "CODE_ATTRIBUTE",
    "PROBLEM_CONTENT_TYPE",
]

__version__ = "0.7.0"  # x-release-please-version

#: The one name the code goes under in logs, spans, tags and event properties.
CODE_ATTRIBUTE = "callsign.code"

#: Content type of an RFC 9457 problem details response.
PROBLEM_CONTENT_TYPE = "application/problem+json"

E = TypeVar("E")

#: The instance attribute that holds the code.
_ATTR = "__callsign_code__"


def _own_code(error: Any) -> Optional[str]:
    """The code in ``error``'s own attribute dict: never a class attribute, property or __getattr__."""
    try:
        code = vars(error).get(_ATTR)
        return code if isinstance(code, str) and code else None
    except Exception:
        return None


def identify(error: E, code: str) -> E:
    """Attach a Callsign code to ``error`` and return the same object.

    Never raises. A value that cannot carry a code (``None``, a string, an object without an
    attribute dict) or an empty ``code`` is returned unchanged. An error that already has a code
    keeps the first one.
    """
    try:
        if error is None or not isinstance(code, str) or not code or _own_code(error) is not None:
            return error
        vars(error)[_ATTR] = code
    except Exception:
        pass
    return error


def get_error_code(error: Any) -> Optional[str]:
    """The code attached directly to ``error``, or ``None``. Never invents one."""
    return _own_code(error)


def is_identified(error: Any) -> bool:
    """True when ``error`` carries a Callsign code."""
    return _own_code(error) is not None


def find_error_code(error: Any, max_depth: int = 10) -> Optional[str]:
    """Like :func:`get_error_code`, but also follows ``__cause__``, ``__context__``, and ``.exceptions``.

    Useful where registered errors get wrapped (``raise ApiError(...) from e``) or grouped in
    Python 3.11+ exception groups (such as ``asyncio.TaskGroup``). Stops after ``max_depth`` links
    and on cycles.
    """
    queue: Deque[Tuple[Any, int]] = deque([(error, 0)])
    seen = set()
    while queue:
        current, depth = queue.popleft()
        if current is None or depth > max_depth or id(current) in seen:
            continue
        seen.add(id(current))
        code = _own_code(current)
        if code is not None:
            return code
        if depth >= max_depth:
            continue
        try:
            nxt = getattr(current, "__cause__", None)
            if nxt is None and not getattr(current, "__suppress_context__", False):
                nxt = getattr(current, "__context__", None)
            if nxt is not None:
                queue.append((nxt, depth + 1))
        except Exception:
            pass
        if isinstance(current, BaseException):
            try:
                exceptions = getattr(current, "exceptions", None)
                if isinstance(exceptions, tuple):
                    for sub in exceptions:
                        if isinstance(sub, BaseException):
                            queue.append((sub, depth + 1))
            except Exception:
                pass
    return None


_CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"


def create_incident_id(now_ms: Optional[int] = None) -> str:
    """An id for one occurrence of an error: 10 time + 10 random Crockford base32 characters."""
    t = max(0, int(time.time() * 1000 if now_ms is None else now_ms))
    head = []
    for _ in range(10):
        head.append(_CROCKFORD[t % 32])
        t //= 32
    tail = [_CROCKFORD[b % 32] for b in os.urandom(10)]
    return "".join(reversed(head)) + "".join(tail)


_TITLES = {
    400: "Bad Request",
    401: "Unauthorized",
    403: "Forbidden",
    404: "Not Found",
    405: "Method Not Allowed",
    409: "Conflict",
    410: "Gone",
    413: "Content Too Large",
    415: "Unsupported Media Type",
    422: "Unprocessable Content",
    429: "Too Many Requests",
    500: "Internal Server Error",
    501: "Not Implemented",
    502: "Bad Gateway",
    503: "Service Unavailable",
    504: "Gateway Timeout",
}


def problem_details(
    error: Any,
    status: int = 500,
    title: Optional[str] = None,
    type: str = "about:blank",
    detail: Optional[str] = None,
    instance: Optional[str] = None,
    incident_id: "Optional[str] | bool" = None,
    extensions: Optional[Dict[str, Any]] = None,
) -> Dict[str, Any]:
    """An RFC 9457 problem details body for ``error``, safe to send to a client.

    It carries the status, a generic title, the code (only when the error has one) and an incident
    id. The error's message and traceback are never included: pass ``detail`` to add text.
    Serve it with ``Content-Type: application/problem+json`` (:data:`PROBLEM_CONTENT_TYPE`).
    """
    if not isinstance(status, int) or isinstance(status, bool) or not 400 <= status <= 599:
        status = 500
    body: Dict[str, Any] = dict(extensions or {})
    body.update({"type": type, "title": title or _TITLES.get(status, "Error"), "status": status})
    body.pop("code", None)
    body.pop("incidentId", None)
    if detail is not None:
        body["detail"] = detail
    if instance is not None:
        body["instance"] = instance
    code = find_error_code(error)
    if code is not None:
        body["code"] = code
    if incident_id is not False:
        body["incidentId"] = incident_id if isinstance(incident_id, str) else create_incident_id()
    return body


def error_attributes(error: Any) -> Dict[str, str]:
    """``{"callsign.code": code}`` for logs, spans and events, or ``{}`` when there is no code.

    For example ``logger.exception("failed", extra=error_attributes(e))``,
    ``span.set_attributes(error_attributes(e))`` or ``sentry_sdk.set_tag(...)``.
    """
    code = find_error_code(error)
    return {CODE_ATTRIBUTE: code} if code is not None else {}
