// The scripted development history. Each event is a code change a developer makes for a
// feature or refactor, written once and applied identically to every approach. Events edit text
// through anchors that do not depend on how errors are coded, so the Callsign and hand-coded
// projects receive exactly the same change. Each event also updates the ground truth: the list
// of error locations that should exist afterwards, tracked independently of any tool.
import {
  cutLines,
  functionText,
  moveFile,
  read,
  replaceAllInSrc,
  replaceOnce,
  write,
} from "./workspace.mjs";

/** Ground truth: one entry per logical error location (an error a user could hit). */
export class Truth {
  constructor(entries) {
    this.entries = entries; // { id, order, file, symbol, message, name, present }
  }
  static fromRegistry(registry) {
    const list = Object.values(registry.errors)
      .filter((e) => e.status === "active")
      .sort((a, b) => (a.file === b.file ? (a.symbol < b.symbol ? -1 : a.symbol > b.symbol ? 1 : a.message < b.message ? -1 : 1) : a.file < b.file ? -1 : 1));
    return new Truth(list.map((e, i) => ({ id: `L${String(i + 1).padStart(2, "0")}`, order: i, file: e.file, symbol: e.symbol, message: e.message, name: null, present: true })));
  }
  clone() {
    return new Truth(this.entries.map((e) => ({ ...e })));
  }
  present() {
    return this.entries.filter((e) => e.present);
  }
  add(id, fields) {
    if (this.entries.some((e) => e.id === id)) throw new Error(`truth id ${id} exists`);
    this.entries.push({ id, order: this.entries.length, name: null, present: true, ...fields });
    return [id];
  }
  /** Updates every present entry matching `where`; returns their ids. */
  update(where, changes) {
    const hits = this.present().filter((e) => Object.entries(where).every(([k, v]) => e[k] === v));
    if (hits.length === 0) throw new Error(`truth: nothing matches ${JSON.stringify(where)}`);
    for (const e of hits) Object.assign(e, changes);
    return hits.map((e) => e.id);
  }
  remove(where) {
    return this.update(where, { present: false });
  }
  restore(id) {
    const e = this.entries.find((x) => x.id === id);
    e.present = true;
    return [id];
  }
  byId(id) {
    return this.entries.find((e) => e.id === id);
  }
}

const THROW = (indent, message) => `${indent}throw new Error("${message}");\n`;

/**
 * Events in order. `apply(ws, state)` edits the project; `truth(t, state)` updates the ground
 * truth and returns the ids of the error locations the change touched. A `branches` event models
 * two contributors working in parallel; a `release` event ships a version.
 */
export const EVENTS = [
  { id: "R1", kind: "release", version: "1.0.0", title: "Release 1.0.0" },
  {
    id: "E01",
    kind: "new-error",
    title: "Add a new error",
    detail: 'applyCoupon gains `throw new Error("Coupon code too long")`.',
    apply(ws) {
      replaceOnce(ws, "src/coupons.ts", "  const coupon = findCoupon(code);\n",
        `  if (code.length > 32) {\n${THROW("    ", "Coupon code too long")}  }\n  const coupon = findCoupon(code);\n`);
    },
    truth: (t) => t.add("N01", { file: "src/coupons.ts", symbol: "applyCoupon", message: "Coupon code too long" }),
  },
  {
    id: "E02",
    kind: "copy",
    title: "Copy and paste a function",
    detail: "getUser is copied to a new getUserByEmail, code and all; only the lookup changes.",
    apply(ws) {
      const original = functionText(ws, "src/db.ts", "getUser");
      const copy = original
        .replace("getUser(id: string)", "getUserByEmail(email: string)")
        .replace("users.get(id.trim())", "[...users.values()].find((u) => u.email === email.trim().toLowerCase())");
      replaceOnce(ws, "src/db.ts", original, `${original}\n${copy}`);
    },
    truth: (t) => t.add("N02", { file: "src/db.ts", symbol: "getUserByEmail", message: "User not found" }),
  },
  {
    id: "E03",
    kind: "rename-file",
    title: "Rename a file",
    detail: "src/payments.ts becomes src/billing.ts (4 errors); imports are updated.",
    apply(ws) {
      moveFile(ws, "src/payments.ts", "src/billing.ts");
      replaceAllInSrc(ws, '"./payments.ts"', '"./billing.ts"');
    },
    truth: (t) => t.update({ file: "src/payments.ts" }, { file: "src/billing.ts" }),
  },
  {
    id: "E04",
    kind: "move-function",
    title: "Move a function to another file",
    detail: "refundCharge moves from src/billing.ts to src/orders.ts, its only caller.",
    apply(ws) {
      const text = functionText(ws, "src/billing.ts", "refundCharge");
      replaceOnce(ws, "src/billing.ts", `\n${text}`, "");
      write(ws, "src/orders.ts", `${read(ws, "src/orders.ts")}\n${text}`);
      replaceOnce(ws, "src/orders.ts", "import { chargeCard, refundCharge, type Card }", "import { chargeCard, type Card }");
    },
    truth: (t) => t.update({ symbol: "refundCharge" }, { file: "src/orders.ts" }),
  },
  {
    id: "E05",
    kind: "rename-function",
    title: "Rename a function",
    detail: "requireRole becomes assertRole everywhere.",
    apply(ws) {
      replaceAllInSrc(ws, "requireRole", "assertRole");
    },
    truth: (t) => t.update({ symbol: "requireRole" }, { symbol: "assertRole" }),
  },
  {
    id: "E06",
    kind: "edit-message",
    title: "Reword two error messages",
    detail: '"Card expired" becomes "Card has expired"; "Insufficient stock" becomes "Not enough stock".',
    apply(ws) {
      replaceAllInSrc(ws, '"Card expired"', '"Card has expired"');
      replaceAllInSrc(ws, '"Insufficient stock"', '"Not enough stock"');
    },
    truth: (t) => [
      ...t.update({ message: "Card expired" }, { message: "Card has expired" }),
      ...t.update({ message: "Insufficient stock" }, { message: "Not enough stock" }),
    ],
  },
  {
    id: "E07",
    kind: "remove-error",
    title: "Remove an error",
    detail: 'The "Order total mismatch" check in checkout is deleted.',
    apply(ws, state) {
      state.removedCheck = cutLines(ws, "src/orders.ts", '"Order total mismatch"', 1, 1);
    },
    truth: (t, state) => {
      const ids = t.remove({ symbol: "checkout", message: "Order total mismatch" });
      state.removedId = ids[0];
      return ids;
    },
  },
  { id: "R2", kind: "release", version: "1.1.0", title: "Release 1.1.0" },
  {
    id: "E08",
    kind: "branches",
    title: "Two contributors add errors in parallel",
    detail:
      'Alice (priceCart) and Bob (reserveStock) each add `throw new Error("Unknown SKU")` on their own branch from the same commit. ' +
      "Alice merges first; Bob's branch is then merged into main.",
    branches: [
      {
        name: "alice",
        apply(ws) {
          replaceOnce(ws, "src/cart.ts", "    const sku = item.sku.trim().toUpperCase();\n",
            `    const sku = item.sku.trim().toUpperCase();\n    if (!/^[A-Z0-9-]+$/.test(sku)) {\n${THROW("      ", "Unknown SKU")}    }\n`);
        },
        truth: (t) => t.add("N03", { file: "src/cart.ts", symbol: "priceCart", message: "Unknown SKU" }),
      },
      {
        name: "bob",
        apply(ws) {
          replaceOnce(ws, "src/inventory.ts", "    if (available(line.sku) < line.quantity) {\n",
            `    if (!stock.has(line.sku)) {\n${THROW("      ", "Unknown SKU")}    }\n    if (available(line.sku) < line.quantity) {\n`);
        },
        truth: (t) => t.add("N04", { file: "src/inventory.ts", symbol: "reserveStock", message: "Unknown SKU" }),
      },
    ],
  },
  {
    id: "E09",
    kind: "new-error-same-name",
    title: "Add a new error whose natural name was used before",
    detail:
      'refundOrder gains a different check with the message "Order total mismatch" (captured amount vs order total), ' +
      "the same wording as the error removed in E07.",
    apply(ws) {
      replaceOnce(ws, "src/orders.ts", "  order.refundedCents = refundCharge(order.capturedCents, order.refundedCents, amountCents);\n",
        `  if (order.capturedCents !== order.totalCents) {\n${THROW("    ", "Order total mismatch")}  }\n  order.refundedCents = refundCharge(order.capturedCents, order.refundedCents, amountCents);\n`);
    },
    truth: (t) => t.add("N05", { file: "src/orders.ts", symbol: "refundOrder", message: "Order total mismatch" }),
  },
  {
    id: "E10",
    kind: "unsupported-pattern",
    title: "Throw through an object of error helpers",
    detail:
      "A new src/problems.ts exports `problems = { notShippable }`; quoteShipping throws `problems.notShippable(region)`. " +
      "Callsign follows the property to the factory (earlier versions reported this site as ambiguous).",
    apply(ws) {
      write(ws, "src/problems.ts",
        "/** Error builders shared by the shipping code. */\n" +
        "export function notShippable(region: string): Error {\n  return new Error(`Cannot ship to ${region}`);\n}\n\n" +
        "export const problems = { notShippable };\n");
      write(ws, "src/shipping.ts", `import { problems } from "./problems.ts";\n${read(ws, "src/shipping.ts")}`);
      replaceOnce(ws, "src/shipping.ts", "  validatePostalCode(address);\n",
        '  validatePostalCode(address);\n  if (address.region === "US-AK") {\n    throw problems.notShippable(address.region);\n  }\n');
    },
    // What a developer who reads Callsign's "ambiguous" report does: call the factory directly.
    refactorAmbiguous(ws) {
      replaceOnce(ws, "src/shipping.ts", 'import { problems } from "./problems.ts";', 'import { notShippable } from "./problems.ts";');
      replaceOnce(ws, "src/shipping.ts", "throw problems.notShippable(address.region);", "throw notShippable(address.region);");
    },
    truth: (t) => t.add("N06", { file: "src/shipping.ts", symbol: "quoteShipping", message: null, name: "NOT_SHIPPABLE" }),
  },
  {
    id: "E11",
    kind: "revert",
    title: "Revert the removal",
    detail: 'The "Order total mismatch" check deleted in E07 is restored from history, exactly as it was.',
    apply(ws, state) {
      replaceOnce(ws, "src/orders.ts", "  reserveStock(quote.lines);\n", `${state.removedCheck}  reserveStock(quote.lines);\n`);
    },
    truth: (t, state) => t.restore(state.removedId),
  },
  { id: "R3", kind: "release", version: "1.2.0", title: "Release 1.2.0" },
];
