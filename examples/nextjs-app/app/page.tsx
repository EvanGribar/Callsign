export default function Home() {
  return (
    <main>
      <h1>Callsign demo shop</h1>
      <ul>
        <li>
          <a href="/orders/1001">Order 1001</a> (works)
        </li>
        <li>
          <a href="/orders/9999">Order 9999</a> (fails with a registered error)
        </li>
        <li>
          <code>POST /api/checkout</code> with <code>{`{"amount": 500, "card": "4000000000000077"}`}</code> (fails with a
          registered error)
        </li>
      </ul>
    </main>
  );
}
