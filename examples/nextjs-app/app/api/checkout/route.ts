import { withResolve } from "@resolve-errors/runtime/next";
import { PaymentDeclined, processPayment } from "@/lib/payments";

export const POST = withResolve(
  async (request: Request) => {
    const body = (await request.json().catch(() => ({}))) as { amount?: number; card?: string };
    const charge = await processPayment({ amount: Number(body.amount), card: String(body.card ?? "") });
    return Response.json({ ok: true, charge });
  },
  {
    // Known, client-facing failures can map to 4xx. Everything else stays a generic 500.
    problem: (error) =>
      error instanceof PaymentDeclined
        ? { status: 402, title: "Payment declined", type: "https://example.com/problems/payment-declined" }
        : {},
  },
);
