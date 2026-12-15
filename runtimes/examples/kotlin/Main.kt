import example.Orders
import io.github.evangribar.callsign.Callsign

fun main() {
    for (id in 1..2) {
        try {
            Orders().load(id)
        } catch (e: RuntimeException) {
            println("CODE " + Callsign.findErrorCode(RuntimeException("request failed", e)))
        }
    }
}
