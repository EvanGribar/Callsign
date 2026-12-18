const ORDERS = new Map([
  ["1001", { id: "1001", total: 4200, status: "paid" }],
  ["1002", { id: "1002", total: 1999, status: "pending" }],
]);

export function getOrder(id) {
  if (!/^\d+$/.test(id)) {
    throw new TypeError("Invalid order id");
  }
  const order = ORDERS.get(id);
  if (!order) {
    throw new Error("Order not found in store");
  }
  return order;
}
