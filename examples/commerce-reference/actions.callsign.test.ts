import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("next/cache", () => ({ updateTag: vi.fn() }));
vi.mock("lib/shopify", () => ({
  addToCart: vi.fn(async () => {
    throw { status: 502, message: "upstream secret: token shpat_123 rejected", query: "mutation { secret }" };
  }),
  createCart: vi.fn(),
  getCart: vi.fn(async () => {
    throw new Error("connect ECONNREFUSED 10.0.0.5:5432");
  }),
  removeFromCart: vi.fn(),
  updateCart: vi.fn(),
}));

const { addItem, removeItem, updateItemQuantity } = await import("./actions");

const CODE = /\(code (SHOP-[0-9A-F]{8}), ref ([0-9A-Z]{20})\)$/;
afterEach(() => vi.restoreAllMocks());

describe("unit test with Shopify mocked: a failed cart action shows the shopper a code and a reference", () => {
  it("addItem: stable code, new reference each time, nothing internal", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const a = (await addItem(null, "variant-1")) as string;
    const b = (await addItem(null, "variant-1")) as string;
    expect(a).toMatch(/^Error adding item to cart \(code /);
    const [, codeA, refA] = CODE.exec(a)!;
    const [, codeB, refB] = CODE.exec(b)!;
    expect(codeA).toBe(codeB); // the failure's identity
    expect(refA).not.toBe(refB); // this occurrence
    // Nothing internal reaches the shopper.
    for (const secret of ["shpat_123", "secret", "ECONNREFUSED", "10.0.0.5", "mutation"]) expect(a).not.toContain(secret);
    // The server log gets the code and the reference, and nothing from the error itself.
    const logged = vi.mocked(console.error).mock.calls.map((c) => c.map(String).join(" ")).join("\n");
    expect(logged).toContain(`${codeA} incident=${refA}`);
    for (const secret of ["shpat_123", "secret", "ECONNREFUSED", "10.0.0.5", "mutation"]) expect(logged).not.toContain(secret);
  });

  it("each failure site has its own code; expected outcomes get none", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const codes = new Set<string>();
    codes.add(CODE.exec((await addItem(null, "v")) as string)![1]!);
    codes.add(CODE.exec((await removeItem(null, "m")) as string)![1]!);
    codes.add(CODE.exec((await updateItemQuantity(null, { merchandiseId: "m", quantity: 1 })) as string)![1]!);
    expect(codes.size).toBe(3);
    // Validation outcome: no code on purpose.
    expect(await addItem(null, undefined)).toBe("Error adding item to cart");
  });
});
