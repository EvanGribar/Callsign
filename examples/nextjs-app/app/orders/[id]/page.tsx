import { withExposedErrorCode } from "@resolve-errors/runtime/next";
import { getOrder } from "@/lib/orders";

export const dynamic = "force-dynamic";

export default async function OrderPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  // Registered errors thrown here reach error.tsx with their identifier as the digest.
  const order = await withExposedErrorCode(() => getOrder(id));
  return (
    <main>
      <h1>Order {order.id}</h1>
      <p>
        Total: ${(order.total / 100).toFixed(2)} · Status: {order.status}
      </p>
    </main>
  );
}
