import { createServer } from "node:http";
import { PROBLEM_CONTENT_TYPE, toProblemDetails } from "@callsign-dev/runtime/http";
import { getOrder } from "./orders.js";
import { PaymentDeclined, charge } from "./payments.js";

// The shop's checkout page. A shopper only ever sees a safe reference (the error code and an
// incident id) when something fails — never the internal message or a stack trace.
const PAGE = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Demo Store - Checkout</title>
<style>
  body { font-family: system-ui, sans-serif; margin: 2rem auto; max-width: 30rem; padding: 0 1rem; color: #1a1a1a; }
  label { display: block; margin: 1rem 0 0.25rem; font-weight: 600; }
  input { width: 100%; padding: 0.5rem; font-size: 1rem; box-sizing: border-box; }
  button { margin-top: 1rem; padding: 0.6rem 1.2rem; font-size: 1rem; cursor: pointer; }
  .chip { margin: 0.25rem 0.25rem 0 0; padding: 0.3rem 0.6rem; font-size: 0.85rem; }
  #result { margin-top: 1.5rem; padding: 1rem; border: 1px solid #ccc; border-radius: 8px; white-space: pre-line; }
  #result:empty { display: none; }
  .code { font-family: ui-monospace, monospace; font-weight: 700; }
</style>
</head>
<body>
  <h1>Demo Store</h1>
  <p>Checkout</p>
  <form id="checkout">
    <label for="amount">Amount</label>
    <input id="amount" type="number" value="500" min="1" required />
    <label for="card">Card number</label>
    <input id="card" type="text" value="4000000000000099" autocomplete="off" required />
    <p>
      <button type="button" class="chip" data-card="4000000000000099">4000...0099 ordinary test card</button>
      <button type="button" class="chip" data-card="4000000000000077">4000...0077 outage simulator</button>
      <button type="button" class="chip" data-card="5555555555554244">5555...4244 everyday card</button>
    </p>
    <button type="submit">Pay</button>
  </form>
  <div id="result" role="status"></div>
<script>
  const result = document.getElementById("result");
  const card = document.getElementById("card");
  document.querySelectorAll(".chip").forEach((chip) => {
    chip.addEventListener("click", () => { card.value = chip.dataset.card; });
  });
  document.getElementById("checkout").addEventListener("submit", async (event) => {
    event.preventDefault();
    result.textContent = "Processing...";
    const response = await fetch("/checkout", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ amount: Number(document.getElementById("amount").value), card: card.value }),
    });
    const body = await response.json();
    result.textContent = "";
    if (body.ok) {
      result.append("Payment approved. Charge: " + body.charge.id);
    } else {
      // What a shopper sees: a safe reference only. The internal message stays on the server.
      result.append("Something went wrong. Please try again later.\\n");
      const line = document.createElement("div");
      line.append("Error code: ");
      const code = document.createElement("span");
      code.className = "code";
      code.textContent = body.code ?? "(none)";
      line.append(code, " (incident " + (body.incidentId ?? "?") + ")");
      result.append(line);
      const copy = document.createElement("button");
      copy.textContent = "Copy code";
      copy.addEventListener("click", () => navigator.clipboard?.writeText(body.code ?? ""));
      result.append(copy);
    }
  });
</script>
</body>
</html>`;

async function readJson(request) {
  let text = "";
  for await (const chunk of request) text += chunk;
  return text ? JSON.parse(text) : {};
}

async function handle(request) {
  const url = new URL(request.url, "http://localhost");
  if (request.method === "GET" && url.pathname === "/") return { html: PAGE };
  const order = /^\/orders\/([^/]+)$/.exec(url.pathname);
  if (request.method === "GET" && order) return getOrder(order[1]);
  if (request.method === "POST" && url.pathname === "/checkout") {
    const body = await readJson(request);
    return { ok: true, charge: await charge({ amount: Number(body.amount), card: String(body.card ?? "") }) };
  }
  return null;
}

export const server = createServer(async (request, response) => {
  try {
    const result = await handle(request);
    if (result?.html) {
      response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      response.end(result.html);
      return;
    }
    response.writeHead(result ? 200 : 404, { "content-type": "application/json" });
    response.end(JSON.stringify(result ?? { error: "not found" }));
  } catch (error) {
    // The client sees a safe reference only: the code and an incident id, never the message or stack.
    const declined = error instanceof PaymentDeclined;
    const problem = toProblemDetails(error, {
      status: declined ? 402 : 500,
      ...(declined ? { title: "Payment Required" } : {}),
      instance: new URL(request.url, "http://localhost").pathname,
    });
    response.writeHead(problem.status, { "content-type": PROBLEM_CONTENT_TYPE, "cache-control": "no-store" });
    response.end(JSON.stringify(problem));
  }
});

if (process.env.PORT) server.listen(Number(process.env.PORT), "127.0.0.1");
