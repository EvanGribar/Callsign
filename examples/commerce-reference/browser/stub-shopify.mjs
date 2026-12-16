// A stand-in Shopify Storefront API over HTTPS. Reachable and well-behaved for everything except
// cart mutations, which fail the way a real store does when a token is rejected: with a GraphQL
// error whose text carries internal detail (a token, the query). The point of the browser test is
// that none of that reaches the shopper.
import { createServer } from "node:https";
import { existsSync, readFileSync } from "node:fs";

const [, , port, keyPath, certPath, failProductsFlag] = process.argv;
export const SECRET = "shpat_SECRET_TOKEN_12345";

createServer({ key: readFileSync(keyPath), cert: readFileSync(certPath) }, (req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    let query = "";
    try {
      query = JSON.parse(body).query ?? "";
    } catch {}
    res.setHeader("content-type", "application/json");
    // While the flag file exists, product queries fail the way an outage does (a page, not an action, fails).
    if (failProductsFlag && existsSync(failProductsFlag) && /products|collection/i.test(query) && !/menu/.test(query)) {
      res.statusCode = 502;
      res.end(JSON.stringify({ errors: [{ message: `Upstream error from internal-store-7 (10.0.0.5) token ${SECRET}` }] }));
    } else if (/cartLinesAdd|cartLinesUpdate|cartLinesRemove|cartCreate/.test(query)) {
      res.end(JSON.stringify({ errors: [{ message: `Access denied for token ${SECRET} on store internal-store-7 (10.0.0.5)` }] }));
    } else if (/menu/.test(query)) {
      res.end(JSON.stringify({ data: { menu: { items: [] } } }));
    } else {
      res.end(JSON.stringify({ data: { cart: null, collections: { edges: [] }, products: { edges: [] } } }));
    }
  });
}).listen(Number(port), "127.0.0.1", () => console.log("stub ready"));
