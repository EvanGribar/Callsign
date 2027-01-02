import { withCallsign } from "@callsign-dev/runtime/next";
import { PaymentDeclined, processPayment } from "@/lib/payments";

export const POST = withCallsign(
  async (request: Request) => {
    const body = (await request.json().catch(() => ({}))) as { amount?: number; card?: string; metadata?: string };
    const charge = await processPayment({
      amount: Number(body.amount),
      card: String(body.card ?? ""),
      metadata: body.metadata,
    });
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
