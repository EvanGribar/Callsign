package io.github.evangribar.callsign;

import static org.junit.jupiter.api.Assertions.*;

import java.lang.ref.WeakReference;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.regex.Pattern;
import org.junit.jupiter.api.Test;

class CallsignConcurrencyTest {
  private static final Pattern INCIDENT_ID_PATTERN = Pattern.compile("^[0-9A-HJKMNP-TV-Z]{20}$");

  @Test
  void concurrentIdentifyFirstCodeWins() throws Exception {
    int threads = 8;
    int rounds = 200;
    ExecutorService pool = Executors.newFixedThreadPool(threads);
    try {
      for (int r = 0; r < rounds; r++) {
        RuntimeException shared = new RuntimeException("shared-" + r);
        CountDownLatch ready = new CountDownLatch(threads);
        CountDownLatch start = new CountDownLatch(1);
        Set<String> observed = ConcurrentHashMap.newKeySet();
        List<Future<?>> futures = new ArrayList<>();

        for (int t = 0; t < threads; t++) {
          final String candidate = String.format("APP-%04X%04X", r, t);
          futures.add(pool.submit(() -> {
            ready.countDown();
            try {
              start.await();
            } catch (InterruptedException e) {
              Thread.currentThread().interrupt();
              return;
            }
            assertSame(shared, Callsign.identify(shared, candidate));
            String code = Callsign.getErrorCode(shared);
            assertNotNull(code);
            observed.add(code);
          }));
        }

        ready.await();
        start.countDown();
        for (Future<?> f : futures) {
          f.get();
        }

        String winner = Callsign.getErrorCode(shared);
        assertNotNull(winner);
        assertEquals(Set.of(winner), observed, "All racing threads must observe the single winning code");
      }
    } finally {
      pool.shutdownNow();
    }
  }

  @Test
  void concurrentGetAndFindErrorCodeAcrossChainsAndCycles() throws Exception {
    int threads = 8;
    int iterations = 2_000;

    RuntimeException depth0 = Callsign.identify(new RuntimeException("d0"), "APP-00000000");

    RuntimeException depth1Inner = Callsign.identify(new RuntimeException("d1-in"), "APP-11111111");
    RuntimeException depth1Outer = new RuntimeException("d1-out", depth1Inner);

    // Exact MAX_DEPTH (10 links: outer -> ... -> root at depth 10)
    RuntimeException depth10 = Callsign.identify(new RuntimeException("d10-root"), "APP-10101010");
    for (int i = 0; i < 10; i++) {
      depth10 = new RuntimeException("d10-" + i, depth10);
    }

    // Beyond MAX_DEPTH (11 links: root at depth 11 should not be reached)
    RuntimeException depth11 = Callsign.identify(new RuntimeException("d11-root"), "APP-11111112");
    for (int i = 0; i < 11; i++) {
      depth11 = new RuntimeException("d11-" + i, depth11);
    }

    // 3-node cycle
    RuntimeException c1 = new RuntimeException("c1");
    RuntimeException c2 = new RuntimeException("c2", c1);
    RuntimeException c3 = new RuntimeException("c3", c2);
    c1.initCause(c3);

    // Throwing getCause()
    RuntimeException badCause = new RuntimeException("bad") {
      @Override
      public synchronized Throwable getCause() {
        throw new IllegalStateException("broken getCause");
      }
    };

    RuntimeException unidentified = new RuntimeException("plain");

    final RuntimeException finalDepth10 = depth10;
    final RuntimeException finalDepth11 = depth11;

    ExecutorService pool = Executors.newFixedThreadPool(threads);
    try {
      CountDownLatch start = new CountDownLatch(1);
      List<Future<?>> futures = new ArrayList<>();
      for (int t = 0; t < threads; t++) {
        futures.add(pool.submit(() -> {
          try {
            start.await();
          } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            return;
          }
          for (int i = 0; i < iterations; i++) {
            assertEquals("APP-00000000", Callsign.getErrorCode(depth0));
            assertEquals("APP-00000000", Callsign.findErrorCode(depth0));
            assertNull(Callsign.getErrorCode(depth1Outer));
            assertEquals("APP-11111111", Callsign.findErrorCode(depth1Outer));
            assertEquals("APP-10101010", Callsign.findErrorCode(finalDepth10));
            assertNull(Callsign.findErrorCode(finalDepth11));
            assertNull(Callsign.findErrorCode(c3));
            assertNull(Callsign.findErrorCode(badCause));
            assertNull(Callsign.getErrorCode(unidentified));
            assertNull(Callsign.findErrorCode(unidentified));
            assertNull(Callsign.findErrorCode(null));
          }
        }));
      }
      start.countDown();
      for (Future<?> f : futures) {
        f.get();
      }
    } finally {
      pool.shutdownNow();
    }
  }

  @Test
  void unreferencedThrowablesAreReclaimedAndExpunged() throws Exception {
    int count = 256;
    List<WeakReference<Throwable>> refs = new ArrayList<>(count);
    for (int i = 0; i < count; i++) {
      RuntimeException e = Callsign.identify(new RuntimeException("ephemeral-" + i), "APP-GC000001");
      assertEquals("APP-GC000001", Callsign.getErrorCode(e));
      refs.add(new WeakReference<>(e));
    }

    int peakSize = Callsign.CODES.size();
    assertTrue(peakSize >= count, "Expected table to contain identified throwables");

    // Encourage GC to reclaim the unreferenced Throwables and enqueue WeakKeys.
    boolean allCleared = false;
    for (int attempt = 0; attempt < 30; attempt++) {
      System.gc();
      byte[][] pressure = new byte[16][64 * 1024];
      assertNotNull(pressure);
      Thread.sleep(20);
      allCleared = refs.stream().allMatch(r -> r.get() == null);
      if (allCleared) break;
    }
    assertTrue(allCleared, "Identified Throwables must not be strongly retained by the code table");

    // Bounded expunge runs on identify() writes; enough writes should drain all enqueued WeakKeys.
    List<RuntimeException> triggers = new ArrayList<>(20);
    for (int i = 0; i < 20; i++) {
      triggers.add(Callsign.identify(new RuntimeException("trigger-" + i), "APP-GC000002"));
    }

    int afterExpungeSize = Callsign.CODES.size();
    assertTrue(
        afterExpungeSize < peakSize - (count / 2),
        "Expected expunge on identify() to reclaim cleared WeakKeys (peak="
            + peakSize
            + ", after="
            + afterExpungeSize
            + ")");
  }

  @Test
  void concurrentIncidentIdsAreUniqueAndValidFormat() throws Exception {
    int threads = 8;
    int perThread = 5_000;
    int total = threads * perThread;
    Set<String> ids = ConcurrentHashMap.newKeySet(total);

    ExecutorService pool = Executors.newFixedThreadPool(threads);
    try {
      CountDownLatch start = new CountDownLatch(1);
      List<Future<?>> futures = new ArrayList<>();
      for (int t = 0; t < threads; t++) {
        futures.add(pool.submit(() -> {
          try {
            start.await();
          } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            return;
          }
          for (int i = 0; i < perThread; i++) {
            String id = Callsign.createIncidentId();
            assertTrue(INCIDENT_ID_PATTERN.matcher(id).matches(), "Invalid incident ID: " + id);
            assertTrue(ids.add(id), "Duplicate incident ID generated: " + id);
          }
        }));
      }
      start.countDown();
      for (Future<?> f : futures) {
        f.get();
      }
    } finally {
      pool.shutdownNow();
    }

    assertEquals(total, ids.size());
  }

  @Test
  void concurrentProblemDetailsAreSafeAndConsistent() throws Exception {
    int threads = 8;
    int perThread = 1_000;
    RuntimeException root = Callsign.identify(new IllegalStateException("top-secret-db-password"), "APP-99999999");
    RuntimeException wrapped = new RuntimeException("outer-secret", root);

    ExecutorService pool = Executors.newFixedThreadPool(threads);
    try {
      CountDownLatch start = new CountDownLatch(1);
      List<Future<?>> futures = new ArrayList<>();
      for (int t = 0; t < threads; t++) {
        futures.add(pool.submit(() -> {
          try {
            start.await();
          } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            return;
          }
          for (int i = 0; i < perThread; i++) {
            Map<String, Object> body = Callsign.problemDetails(wrapped, 503);
            assertEquals("Service Unavailable", body.get("title"));
            assertEquals(503, body.get("status"));
            assertEquals("APP-99999999", body.get("code"));
            String incidentId = (String) body.get("incidentId");
            assertNotNull(incidentId);
            assertTrue(INCIDENT_ID_PATTERN.matcher(incidentId).matches());
            assertFalse(body.toString().contains("secret"));
          }
        }));
      }
      start.countDown();
      for (Future<?> f : futures) {
        f.get();
      }
    } finally {
      pool.shutdownNow();
    }
  }
}
