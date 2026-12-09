import { getOrder } from "./orders.js";

/** Only paid orders can be refunded. */
export function refund(id) {
  const order = getOrder(id);
  if (order.status !== "paid") {
    throw new Error("Refund window closed");
  }
  return { ...order, status: "refunded" };
}
