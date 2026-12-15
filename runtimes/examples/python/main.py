from callsign import find_error_code

from app.orders import load

for order_id in (1, 2, 3):
    try:
        try:
            load(order_id)
        except Exception as e:
            raise RuntimeError("request failed") from e
    except RuntimeError as wrapped:
        print("CODE", find_error_code(wrapped))
