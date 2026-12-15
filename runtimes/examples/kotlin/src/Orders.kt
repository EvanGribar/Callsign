package example

class OrderNotFound(message: String) : RuntimeException(message)

class Orders {
    fun load(id: Int): String {
        if (id == 1) throw IllegalArgumentException("order id must be positive")
        if (id == 2) throw OrderNotFound("order $id not found")
        return "ok"
    }
}
