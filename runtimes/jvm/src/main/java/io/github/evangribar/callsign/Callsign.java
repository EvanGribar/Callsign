package io.github.evangribar.callsign;

import java.lang.ref.ReferenceQueue;
import java.lang.ref.WeakReference;
import java.security.SecureRandom;
import java.util.Collections;
import java.util.HashMap;
import java.util.IdentityHashMap;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.Set;

/**
 * Callsign runtime for Java and Kotlin: carries Callsign error codes on exceptions.
 *
 * <p>{@code callsign generate} rewrites {@code throw new OrderNotFound(id);} as
 * {@code throw Callsign.identify(new OrderNotFound(id), "APP-8F29C2A1");}. {@link #identify}
 * returns the very same exception (with its own static type), so the program behaves exactly as
 * before. The code is kept outside the exception, in a table keyed by identity that does not keep
 * the exception alive: it never changes the exception's type, message, stack trace, cause,
 * suppressed exceptions, {@code toString()} or serialized form.
 *
 * <p>No dependencies. No method here throws.
 */
public final class Callsign {
  /** The one name the code goes under in logs (MDC), spans, tags and event properties. */
  public static final String CODE_ATTRIBUTE = "callsign.code";

  /** Content type of an RFC 9457 problem details response. */
  public static final String PROBLEM_CONTENT_TYPE = "application/problem+json";

  private static final int MAX_DEPTH = 10;
  private static final String CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
  private static final SecureRandom RANDOM = new SecureRandom();

  private Callsign() {}

  // ------------------------------------------------------------ the code table

  /** A weak key compared by identity, so an exception that overrides equals cannot be confused. */
  private static final class Key extends WeakReference<Throwable> {
    private final int hash;

    Key(Throwable referent, ReferenceQueue<Throwable> queue) {
      super(referent, queue);
      this.hash = System.identityHashCode(referent);
    }

    @Override
    public int hashCode() {
      return hash;
    }

    @Override
    public boolean equals(Object other) {
      if (this == other) return true;
      if (!(other instanceof Key)) return false;
      Throwable mine = get();
      return mine != null && mine == ((Key) other).get();
    }
  }

  private static final ReferenceQueue<Throwable> QUEUE = new ReferenceQueue<>();
  private static final Map<Key, String> CODES = new HashMap<>();

  private static void expunge() {
    for (Object ref; (ref = QUEUE.poll()) != null; ) CODES.remove(ref);
  }

  /**
   * Attach a Callsign code to {@code error} and return the same object. Never throws: a null error
   * or null/empty code is returned as is, and an error that already has a code keeps the first one.
   */
  public static <T extends Throwable> T identify(T error, String code) {
    if (error == null || code == null || code.isEmpty()) return error;
    try {
      synchronized (CODES) {
        expunge();
        Key key = new Key(error, QUEUE);
        if (!CODES.containsKey(key)) CODES.put(key, code);
      }
    } catch (RuntimeException ignored) {
      // Never let error reporting break the program.
    }
    return error;
  }

  /** The code attached directly to {@code error}, or null. Never invents one. */
  public static String getErrorCode(Throwable error) {
    if (error == null) return null;
    synchronized (CODES) {
      expunge();
      String code = CODES.get(new Key(error, null));
      return (code == null || code.isEmpty()) ? null : code;
    }
  }

  /** True when {@code error} carries a code. */
  public static boolean isIdentified(Throwable error) {
    return getErrorCode(error) != null;
  }

  /**
   * Like {@link #getErrorCode}, but also follows {@link Throwable#getCause()}, where registered
   * exceptions get wrapped ({@code new ServiceException("...", e)}). Stops after 10 links and on
   * cycles.
   */
  public static String findErrorCode(Throwable error) {
    Set<Throwable> seen = Collections.newSetFromMap(new IdentityHashMap<>());
    Throwable current = error;
    for (int depth = 0; current != null && depth <= MAX_DEPTH && seen.add(current); depth++) {
      String code = getErrorCode(current);
      if (code != null) return code;
      try {
        current = current.getCause();
      } catch (RuntimeException e) {
        return null;
      }
    }
    return null;
  }

  // ------------------------------------------------------------ incidents and responses

  /** An id for one occurrence of an error: 10 time + 10 random Crockford base32 characters. */
  public static String createIncidentId() {
    return createIncidentId(System.currentTimeMillis());
  }

  static String createIncidentId(long nowMillis) {
    char[] out = new char[20];
    long t = Math.max(0, nowMillis);
    for (int i = 9; i >= 0; i--) {
      out[i] = CROCKFORD.charAt((int) (t % 32));
      t /= 32;
    }
    byte[] random = new byte[10];
    RANDOM.nextBytes(random);
    for (int i = 0; i < 10; i++) out[10 + i] = CROCKFORD.charAt((random[i] & 0xff) % 32);
    return new String(out);
  }

  private static final Map<Integer, String> TITLES = new HashMap<>();

  static {
    TITLES.put(400, "Bad Request");
    TITLES.put(401, "Unauthorized");
    TITLES.put(403, "Forbidden");
    TITLES.put(404, "Not Found");
    TITLES.put(405, "Method Not Allowed");
    TITLES.put(409, "Conflict");
    TITLES.put(410, "Gone");
    TITLES.put(413, "Content Too Large");
    TITLES.put(415, "Unsupported Media Type");
    TITLES.put(422, "Unprocessable Content");
    TITLES.put(429, "Too Many Requests");
    TITLES.put(500, "Internal Server Error");
    TITLES.put(501, "Not Implemented");
    TITLES.put(502, "Bad Gateway");
    TITLES.put(503, "Service Unavailable");
    TITLES.put(504, "Gateway Timeout");
  }

  /**
   * An RFC 9457 problem details body for {@code error}, safe to send to a client: status, a generic
   * title, the code (only when the error has one) and a new incident id. The exception's message and
   * stack trace are never included. Serialize it with your JSON library and send it as {@link
   * #PROBLEM_CONTENT_TYPE}.
   */
  public static Map<String, Object> problemDetails(Throwable error, int status) {
    if (status < 400 || status > 599) status = 500;
    Map<String, Object> body = new LinkedHashMap<>();
    body.put("type", "about:blank");
    body.put("title", TITLES.getOrDefault(status, "Error"));
    body.put("status", status);
    String code = findErrorCode(error);
    if (code != null) body.put("code", code);
    body.put("incidentId", createIncidentId());
    return body;
  }

  /**
   * {@code {"callsign.code": code}} for a log record, span or event, or an empty map. With SLF4J:
   * {@code MDC.setContextMap(...)}, or {@code MDC.put(Callsign.CODE_ATTRIBUTE, code)}.
   */
  public static Map<String, String> attributes(Throwable error) {
    String code = findErrorCode(error);
    return code == null ? Collections.emptyMap() : Collections.singletonMap(CODE_ATTRIBUTE, code);
  }
}
