import { identify } from "@resolve-errors/runtime";

export interface Order {
  id: string;
  total: number;
  status: "paid" | "pending";
}

const ORDERS: Record<string, Order> = {
  "1001": { id: "1001", total: 4200, status: "paid" },
  "1002": { id: "1002", total: 1999, status: "pending" },
};

export async function getOrder(id: string): Promise<Order> {
  if (!/^\d+$/.test(id)) {
    throw identify(new TypeError(`Invalid order id`), "SHOP-F7C9DEEF");
  }
  const order = ORDERS[id];
  if (!order) {
    throw identify(new Error("Order not found in store"), "SHOP-F208F4C2");
  }
  return order;
}
