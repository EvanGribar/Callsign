"""Orders service."""
from app.errors import OrderNotFound


def load(order_id):
    if order_id == 1:
        raise ValueError("order id must be positive")
    if order_id == 2:
        raise OrderNotFound(f"order {order_id} not found")
    if order_id == 3:
        raise OrderNotFound
    return {"id": order_id}
