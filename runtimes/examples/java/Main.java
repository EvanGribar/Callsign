import com.example.Orders;
import io.github.evangribar.callsign.Callsign;

public class Main {
  public static void main(String[] args) {
    for (int id = 1; id <= 2; id++) {
      try {
        new Orders().load(id);
      } catch (RuntimeException e) {
        System.out.println("CODE " + Callsign.findErrorCode(new RuntimeException("request failed", e)));
      }
    }
  }
}
