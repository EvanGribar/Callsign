using System;
using System.Collections.Generic;
using System.Runtime.CompilerServices;
using System.Security.Cryptography;

namespace CallsignRuntime
{
    /// <summary>
    /// Callsign runtime for .NET: carries Callsign error codes on exceptions.
    /// </summary>
    /// <remarks>
    /// <c>callsign generate</c> rewrites <c>throw new OrderNotFoundException(id);</c> as
    /// <c>throw Callsign.Identify(new OrderNotFoundException(id), "APP-8F29C2A1");</c>.
    /// <see cref="Identify{T}"/> returns the very same exception with its own static type, so the
    /// program behaves exactly as before. The code is kept in a <see cref="ConditionalWeakTable{TKey,TValue}"/>,
    /// keyed by identity and never keeping the exception alive: the exception's type, message,
    /// stack trace, <see cref="Exception.Data"/>, <see cref="Exception.InnerException"/> and
    /// <c>ToString()</c> are unchanged. No dependencies; no method here throws.
    /// </remarks>
    public static class Callsign
    {
        /// <summary>The one name the code goes under in logs, spans, tags and event properties.</summary>
        public const string CodeAttribute = "callsign.code";

        /// <summary>Content type of an RFC 9457 problem details response.</summary>
        public const string ProblemContentType = "application/problem+json";

        private const int MaxDepth = 10;
        private const string Crockford = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
        private static readonly ConditionalWeakTable<Exception, string> Codes = new ConditionalWeakTable<Exception, string>();
        private static readonly object Gate = new object();

        /// <summary>
        /// Attach a Callsign code to <paramref name="error"/> and return the same object. Never
        /// throws; null or empty codes are ignored, and an exception that already has a code keeps
        /// the first one.
        /// </summary>
        public static T Identify<T>(T error, string code) where T : Exception
        {
            if (error == null || string.IsNullOrEmpty(code)) return error;
            try
            {
                lock (Gate)
                {
                    if (!Codes.TryGetValue(error, out _)) Codes.Add(error, code);
                }
            }
            catch (Exception)
            {
                // Never let error reporting break the program.
            }
            return error;
        }

        /// <summary>The code attached directly to <paramref name="error"/>, or null. Never invents one.</summary>
        public static string GetErrorCode(Exception error)
        {
            if (error == null) return null;
            return Codes.TryGetValue(error, out var code) && !string.IsNullOrEmpty(code) ? code : null;
        }

        /// <summary>True when <paramref name="error"/> carries a code.</summary>
        public static bool IsIdentified(Exception error) => GetErrorCode(error) != null;

        /// <summary>
        /// Like <see cref="GetErrorCode"/>, but also follows <see cref="Exception.InnerException"/>
        /// and the inner exceptions of an <see cref="AggregateException"/> (as thrown by tasks), up to
        /// 10 levels deep.
        /// </summary>
        public static string FindErrorCode(Exception error) => Find(error, 0, new HashSet<Exception>(ReferenceComparer.Instance));

        private static string Find(Exception error, int depth, HashSet<Exception> seen)
        {
            if (error == null || depth > MaxDepth || !seen.Add(error)) return null;
            var code = GetErrorCode(error);
            if (code != null) return code;
            try
            {
                if (error is AggregateException aggregate)
                {
                    foreach (var inner in aggregate.InnerExceptions)
                    {
                        code = Find(inner, depth + 1, seen);
                        if (code != null) return code;
                    }
                    return null;
                }
                return Find(error.InnerException, depth + 1, seen);
            }
            catch (Exception)
            {
                return null;
            }
        }

        /// <summary>An id for one occurrence of an error: 10 time + 10 random Crockford base32 characters.</summary>
        public static string CreateIncidentId() => CreateIncidentId(DateTimeOffset.UtcNow.ToUnixTimeMilliseconds());

        internal static string CreateIncidentId(long nowMillis)
        {
            var output = new char[20];
            var t = Math.Max(0, nowMillis);
            for (var i = 9; i >= 0; i--)
            {
                output[i] = Crockford[(int)(t % 32)];
                t /= 32;
            }
            var random = new byte[10];
            using (var rng = RandomNumberGenerator.Create()) rng.GetBytes(random);
            for (var i = 0; i < 10; i++) output[10 + i] = Crockford[random[i] % 32];
            return new string(output);
        }

        private static readonly Dictionary<int, string> Titles = new Dictionary<int, string>
        {
            [400] = "Bad Request", [401] = "Unauthorized", [403] = "Forbidden", [404] = "Not Found",
            [405] = "Method Not Allowed", [409] = "Conflict", [410] = "Gone", [413] = "Content Too Large",
            [415] = "Unsupported Media Type", [422] = "Unprocessable Content", [429] = "Too Many Requests",
            [500] = "Internal Server Error", [501] = "Not Implemented", [502] = "Bad Gateway",
            [503] = "Service Unavailable", [504] = "Gateway Timeout",
        };

        /// <summary>
        /// An RFC 9457 problem details body for <paramref name="error"/>, safe to send to a client:
        /// status, a generic title, the code (only when the exception has one) and a new incident id.
        /// The message and stack trace are never included. In ASP.NET Core, return it with
        /// <c>Results.Json(body, statusCode: status, contentType: Callsign.ProblemContentType)</c>.
        /// </summary>
        public static IDictionary<string, object> ProblemDetails(Exception error, int status = 500)
        {
            if (status < 400 || status > 599) status = 500;
            var body = new Dictionary<string, object>
            {
                ["type"] = "about:blank",
                ["title"] = Titles.TryGetValue(status, out var title) ? title : "Error",
                ["status"] = status,
            };
            var code = FindErrorCode(error);
            if (code != null) body["code"] = code;
            body["incidentId"] = CreateIncidentId();
            return body;
        }

        /// <summary>
        /// <c>{"callsign.code": code}</c> for a log scope, span or event, or an empty dictionary.
        /// With Microsoft.Extensions.Logging: <c>using (logger.BeginScope(Callsign.Attributes(e))) ...</c>;
        /// with OpenTelemetry: <c>activity?.SetTag(Callsign.CodeAttribute, code)</c>.
        /// </summary>
        public static IDictionary<string, object> Attributes(Exception error)
        {
            var code = FindErrorCode(error);
            var result = new Dictionary<string, object>();
            if (code != null) result[CodeAttribute] = code;
            return result;
        }

        private sealed class ReferenceComparer : IEqualityComparer<Exception>
        {
            public static readonly ReferenceComparer Instance = new ReferenceComparer();
            public bool Equals(Exception x, Exception y) => ReferenceEquals(x, y);
            public int GetHashCode(Exception obj) => RuntimeHelpers.GetHashCode(obj);
        }
    }
}
