package io.github.evangribar.callsign;

import static org.junit.jupiter.api.Assertions.*;

import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.ObjectInputStream;
import java.io.ObjectOutputStream;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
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

  private static Path findContractPath() {
    Path dir = Path.of("").toAbsolutePath();
    while (dir != null) {
      Path candidate = dir.resolve("spec").resolve("conformance").resolve("runtime-contract.json");
      if (Files.isRegularFile(candidate)) return candidate;
      dir = dir.getParent();
    }
    throw new IllegalStateException("Could not locate spec/conformance/runtime-contract.json");
  }

  @SuppressWarnings("unchecked")
  private static RuntimeException buildContractNode(Map<String, Object> node) {
    RuntimeException err =
        node.containsKey("cause")
            ? new RuntimeException("wrap", buildContractNode((Map<String, Object>) node.get("cause")))
            : new RuntimeException("err");
    if (node.containsKey("code")) {
      Callsign.identify(err, (String) node.get("code"));
    }
    return err;
  }

  @Test
  @SuppressWarnings("unchecked")
  void sharedRuntimeContractVectors() throws Exception {
    String raw = Files.readString(findContractPath(), StandardCharsets.UTF_8);
    Map<String, Object> contract = (Map<String, Object>) new MiniJson(raw).parseValue();
    Set<String> capabilities = Set.of("cause-cycle");

    for (Object item : (List<Object>) contract.get("identifyCases")) {
      Map<String, Object> tc = (Map<String, Object>) item;
      RuntimeException err = new RuntimeException((String) tc.get("id"));
      for (Object s : (List<Object>) tc.get("steps")) {
        Map<String, Object> step = (Map<String, Object>) s;
        assertSame(err, Callsign.identify(err, (String) step.get("code")));
        assertEquals(step.get("expectIdentified"), Callsign.isIdentified(err));
        assertEquals(step.get("expectCode"), Callsign.getErrorCode(err));
      }
    }

    int executed = 0;
    for (Object item : (List<Object>) contract.get("findCases")) {
      Map<String, Object> tc = (Map<String, Object>) item;
      List<Object> reqs = (List<Object>) tc.getOrDefault("requires", List.of());
      if (!reqs.stream().allMatch(r -> capabilities.contains((String) r))) continue;
      executed++;
      String kind = (String) tc.get("kind");
      String expectFind = (String) tc.get("expectFindCode");
      if ("node".equals(kind)) {
        RuntimeException err = buildContractNode((Map<String, Object>) tc.get("node"));
        assertEquals(tc.get("expectGetCode"), Callsign.getErrorCode(err));
        assertEquals(expectFind, Callsign.findErrorCode(err));
      } else if ("depth-chain".equals(kind)) {
        RuntimeException cur = Callsign.identify(new RuntimeException("leaf"), (String) tc.get("leafCode"));
        int depth = ((Number) tc.get("depth")).intValue();
        for (int i = 0; i < depth; i++) cur = new RuntimeException("wrap-" + i, cur);
        assertEquals(expectFind, Callsign.findErrorCode(cur));
      } else if ("cycle".equals(kind)) {
        RuntimeException a = new RuntimeException("a");
        RuntimeException b = new RuntimeException("b", a);
        a.initCause(b);
        assertEquals(expectFind, Callsign.findErrorCode(a));
      }
    }
    assertTrue(executed > 0);
  }

  /** Minimal dependency-free JSON parser for reading spec/conformance/runtime-contract.json. */
  private static final class MiniJson {
    private final String s;
    private int i;

    MiniJson(String s) {
      this.s = s;
    }

    Object parseValue() {
      skipWs();
      char c = s.charAt(i);
      if (c == '{') return parseObject();
      if (c == '[') return parseArray();
      if (c == '"') return parseString();
      if (c == 't') {
        i += 4;
        return Boolean.TRUE;
      }
      if (c == 'f') {
        i += 5;
        return Boolean.FALSE;
      }
      if (c == 'n') {
        i += 4;
        return null;
      }
      int start = i;
      while (i < s.length() && (Character.isDigit(s.charAt(i)) || s.charAt(i) == '-')) i++;
      return Integer.parseInt(s.substring(start, i));
    }

    private Map<String, Object> parseObject() {
      Map<String, Object> map = new LinkedHashMap<>();
      i++; // '{'
      skipWs();
      if (s.charAt(i) == '}') {
        i++;
        return map;
      }
      while (true) {
        skipWs();
        String key = parseString();
        skipWs();
        i++; // ':'
        map.put(key, parseValue());
        skipWs();
        if (s.charAt(i) == ',') {
          i++;
        } else {
          i++; // '}'
          return map;
        }
      }
    }

    private List<Object> parseArray() {
      List<Object> list = new ArrayList<>();
      i++; // '['
      skipWs();
      if (s.charAt(i) == ']') {
        i++;
        return list;
      }
      while (true) {
        list.add(parseValue());
        skipWs();
        if (s.charAt(i) == ',') {
          i++;
        } else {
          i++; // ']'
          return list;
        }
      }
    }

    private String parseString() {
      i++; // '"'
      StringBuilder sb = new StringBuilder();
      while (s.charAt(i) != '"') {
        char c = s.charAt(i++);
        if (c == '\\') {
          char esc = s.charAt(i++);
          if (esc == 'n') sb.append('\n');
          else if (esc == 't') sb.append('\t');
          else sb.append(esc);
        } else {
          sb.append(c);
        }
      }
      i++; // '"'
      return sb.toString();
    }

    private void skipWs() {
      while (i < s.length() && Character.isWhitespace(s.charAt(i))) i++;
    }
  }
}
