package io.github.evangribar.callsign;

import java.lang.ref.ReferenceQueue;
import java.lang.ref.WeakReference;
import java.security.NoSuchAlgorithmException;
import java.security.SecureRandom;
import java.util.Collections;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.atomic.AtomicBoolean;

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
  private static final int EXPUNGE_BATCH_SIZE = 32;
  private static final String CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

  private Callsign() {}

  // ------------------------------------------------------------ the code table

  /**
   * A weak storage key compared by identity, so an exception that overrides equals cannot be
   * confused and cleared keys still match themselves for removal.
   */
  private static final class WeakKey extends WeakReference<Throwable> {
    private final int hash;

    WeakKey(Throwable referent, ReferenceQueue<Throwable> queue) {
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
      Throwable mine = get();
      if (mine == null) return false;
      if (other instanceof WeakKey) return mine == ((WeakKey) other).get();
      if (other instanceof ProbeKey) return mine == ((ProbeKey) other).referent;
      return false;
    }
  }

  /** Lightweight non-weak lookup key sharing identity hash and symmetric equals with WeakKey. */
  private static final class ProbeKey {
    private final Throwable referent;
    private final int hash;

    ProbeKey(Throwable referent) {
      this.referent = referent;
      this.hash = System.identityHashCode(referent);
    }

    @Override
    public int hashCode() {
      return hash;
    }

    @Override
    public boolean equals(Object other) {
      if (this == other) return true;
      if (other instanceof WeakKey) return referent == ((WeakKey) other).get();
      if (other instanceof ProbeKey) return referent == ((ProbeKey) other).referent;
      return false;
    }
  }

  private static final ReferenceQueue<Throwable> QUEUE = new ReferenceQueue<>();
  private static final AtomicBoolean EXPUNGING = new AtomicBoolean(false);
  static final ConcurrentHashMap<Object, String> CODES = new ConcurrentHashMap<>();

  private static void expunge() {
    if (EXPUNGING.get() || !EXPUNGING.compareAndSet(false, true)) return;
    try {
      for (int i = 0; i < EXPUNGE_BATCH_SIZE; i++) {
        Object ref = QUEUE.poll();
        if (ref == null) break;
        CODES.remove(ref);
      }
    } finally {
      EXPUNGING.set(false);
    }
  }

  /**
   * Attach a Callsign code to {@code error} and return the same object. Never throws: a null error
   * or null/empty code is returned as is, and an error that already has a code keeps the first one.
   */
  public static <T extends Throwable> T identify(T error, String code) {
    if (error == null || code == null || code.isEmpty()) return error;
    try {
      expunge();
      CODES.putIfAbsent(new WeakKey(error, QUEUE), code);
    } catch (RuntimeException ignored) {
      // Never let error reporting break the program.
    }
    return error;
  }

  /** The code attached directly to {@code error}, or null. Never invents one. */
  public static String getErrorCode(Throwable error) {
    if (error == null) return null;
    String code = CODES.get(new ProbeKey(error));
    return (code == null || code.isEmpty()) ? null : code;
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
    if (error == null) return null;
    String code = getErrorCode(error);
    if (code != null) return code;

    Throwable current;
    try {
      current = error.getCause();
    } catch (RuntimeException e) {
      return null;
    }
    if (current == null || current == error) return null;

    code = getErrorCode(current);
    if (code != null) return code;

    Throwable next;
    try {
      next = current.getCause();
    } catch (RuntimeException e) {
      return null;
    }
    if (next == null || next == error || next == current) return null;

    Throwable[] seen = new Throwable[MAX_DEPTH];
    seen[0] = error;
    seen[1] = current;
    int seenCount = 2;
    current = next;

    for (int depth = 2; depth <= MAX_DEPTH; depth++) {
      code = getErrorCode(current);
      if (code != null) return code;
      if (depth == MAX_DEPTH) return null;
      try {
        next = current.getCause();
      } catch (RuntimeException e) {
        return null;
      }
      if (next == null) return null;
      seen[seenCount++] = current;
      for (int i = 0; i < seenCount; i++) {
        if (seen[i] == next) return null;
      }
      current = next;
    }
    return null;
  }

  // ------------------------------------------------------------ incidents and responses

  /**
   * Fixed power-of-two pool of independent per-instance CSPRNGs so concurrent callers do not
   * contend on a single SecureRandom lock or default NativePRNG static lock.
   */
  private static final class RandomPool {
    private static final SecureRandom[] STRIPES;
    private static final int STRIPE_MASK;

    static {
      int minStripes = Math.max(16, Runtime.getRuntime().availableProcessors() * 2);
      int count = 1 << (32 - Integer.numberOfLeadingZeros(minStripes - 1));
      SecureRandom[] stripes = new SecureRandom[count];
      SecureRandom seeder = new SecureRandom();
      for (int i = 0; i < count; i++) {
        stripes[i] = createStripe(seeder);
      }
      STRIPES = stripes;
      STRIPE_MASK = count - 1;
    }

    private static SecureRandom createStripe(SecureRandom seeder) {
      SecureRandom rng;
      try {
        rng = SecureRandom.getInstance("DRBG");
      } catch (NoSuchAlgorithmException e) {
        try {
          rng = SecureRandom.getInstance("SHA1PRNG");
        } catch (NoSuchAlgorithmException fallback) {
          rng = new SecureRandom();
        }
      }
      byte[] seed = new byte[32];
      seeder.nextBytes(seed);
      rng.setSeed(seed);
      return rng;
    }

    static void nextBytes(byte[] out) {
      long id = Thread.currentThread().getId();
      int index = (int) (id ^ (id >>> 16)) & STRIPE_MASK;
      STRIPES[index].nextBytes(out);
    }
  }

  /** An id for one occurrence of an error: 10 time + 10 random Crockford base32 characters. */
  public static String createIncidentId() {
    return createIncidentId(System.currentTimeMillis());
  }

  static String createIncidentId(long nowMillis) {
    char[] out = new char[20];
    long t = Math.max(0, nowMillis);
    for (int i = 9; i >= 0; i--) {
      out[i] = CROCKFORD.charAt((int) (t & 31));
      t >>>= 5;
    }
    byte[] random = new byte[10];
    RandomPool.nextBytes(random);
    for (int i = 0; i < 10; i++) out[10 + i] = CROCKFORD.charAt(random[i] & 31);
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
