import { headers } from "next/headers";

export const dynamic = "force-dynamic";

export default async function Root({ children }) {
  const h = await headers();
  if (h.get("x-fail-layout")) {
    const { identify } = await import("@callsign-dev/runtime/next");
    throw identify(new Error("layout secret key=sk_live_LAYOUT"), "APP-AAAAAAA1");
  }
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
