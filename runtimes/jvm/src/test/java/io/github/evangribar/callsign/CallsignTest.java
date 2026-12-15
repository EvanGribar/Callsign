package io.github.evangribar.callsign;

import static org.junit.jupiter.api.Assertions.*;

import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.ObjectInputStream;
import java.io.ObjectOutputStream;
import java.util.Map;
import org.junit.jupiter.api.Test;

class CallsignTest {
  static final String CODE = "APP-8F29C2A1";

  static class OrderNotFound extends RuntimeException {
    OrderNotFound(String m) {
      super(m);
    }
  }

  static class Equalish extends RuntimeException {
    @Override
    public boolean equals(Object o) {
      return true;
    }

    @Override
    public int hashCode() {
      return 1;
    }
  }

  @Test
  void identifyReturnsTheSameTypedObject() {
    OrderNotFound e = new OrderNotFound("gone");
    OrderNotFound same = Callsign.identify(e, CODE);
    assertSame(e, same);
    assertEquals(CODE, Callsign.getErrorCode(e));
    assertTrue(Callsign.isIdentified(e));
    assertEquals("gone", e.getMessage());
  }

  @Test
  void throwBehavesAsBefore() {
    OrderNotFound thrown = assertThrows(OrderNotFound.class, () -> {
      throw Callsign.identify(new OrderNotFound("gone"), CODE);
    });
    assertEquals(CODE, Callsign.getErrorCode(thrown));
    assertFalse(thrown.toString().contains(CODE));
  }

  @Test
  void firstCodeWinsAndNothingIsInvented() {
    RuntimeException e = Callsign.identify(new RuntimeException("x"), CODE);
    Callsign.identify(e, "APP-00000000");
    assertEquals(CODE, Callsign.getErrorCode(e));
    assertNull(Callsign.getErrorCode(new RuntimeException()));
    assertNull(Callsign.getErrorCode(null));
    assertNull(Callsign.identify((RuntimeException) null, CODE));
  }

  @Test
  void identityNotEquality() {
    Equalish a = Callsign.identify(new Equalish(), CODE);
    assertEquals(CODE, Callsign.getErrorCode(a));
    assertNull(Callsign.getErrorCode(new Equalish()));
  }

  @Test
  void findFollowsCausesAndStopsOnCycles() {
    RuntimeException inner = Callsign.identify(new IllegalStateException("inner"), CODE);
    RuntimeException outer = new RuntimeException("outer", inner);
    assertNull(Callsign.getErrorCode(outer));
    assertEquals(CODE, Callsign.findErrorCode(outer));
    RuntimeException a = new RuntimeException("a");
    RuntimeException b = new RuntimeException("b", a);
    a.initCause(b);
    assertNull(Callsign.findErrorCode(a));
  }

  @Test
  void serializedFormIsUnchanged() throws Exception {
    OrderNotFound plain = new OrderNotFound("gone");
    OrderNotFound tagged = Callsign.identify(new OrderNotFound("gone"), CODE);
    plain.setStackTrace(new StackTraceElement[0]);
    tagged.setStackTrace(new StackTraceElement[0]);
    assertArrayEquals(serialize(plain), serialize(tagged));
    Object copy = new ObjectInputStream(new ByteArrayInputStream(serialize(tagged))).readObject();
    assertNull(Callsign.getErrorCode((Throwable) copy));
  }

  private static byte[] serialize(Object o) throws Exception {
    ByteArrayOutputStream out = new ByteArrayOutputStream();
    try (ObjectOutputStream oos = new ObjectOutputStream(out)) {
      oos.writeObject(o);
    }
    return out.toByteArray();
  }

  @Test
  void incidentIds() {
    assertTrue(Callsign.createIncidentId().matches("^[0-9A-HJKMNP-TV-Z]{20}$"));
    assertTrue(Callsign.createIncidentId(1).compareTo(Callsign.createIncidentId(1_000_000_000_000L)) < 0);
  }

  @Test
  void problemDetailsAreSafe() {
    Map<String, Object> body = Callsign.problemDetails(Callsign.identify(new RuntimeException("secret"), CODE), 404);
    assertEquals("Not Found", body.get("title"));
    assertEquals(404, body.get("status"));
    assertEquals(CODE, body.get("code"));
    assertFalse(body.toString().contains("secret"));
    Map<String, Object> plain = Callsign.problemDetails(new RuntimeException(), 999);
    assertEquals(500, plain.get("status"));
    assertFalse(plain.containsKey("code"));
  }

  @Test
  void attributes() {
    assertEquals(Map.of(Callsign.CODE_ATTRIBUTE, CODE), Callsign.attributes(Callsign.identify(new RuntimeException(), CODE)));
    assertTrue(Callsign.attributes(new RuntimeException()).isEmpty());
  }
}
