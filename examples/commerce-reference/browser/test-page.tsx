import { AddToCart } from "components/cart/add-to-cart";
import { Suspense } from "react";

// A product page reduced to what the browser test needs: the real AddToCart component, the real
// cart action and the real Shopify client, with a product built here instead of read from a store.
const money = { amount: "10.0", currencyCode: "USD" };
const product = {
  id: "gid://shopify/Product/1",
  handle: "test-shirt",
  availableForSale: true,
  title: "Test shirt",
  description: "",
  descriptionHtml: "",
  options: [],
  priceRange: { maxVariantPrice: money, minVariantPrice: money },
  variants: [{ id: "gid://shopify/ProductVariant/1", title: "Default", availableForSale: true, selectedOptions: [], price: money }],
  featuredImage: { url: "https://example.com/a.png", altText: "", width: 1, height: 1 },
  images: [],
  seo: { title: "", description: "" },
  tags: [],
  updatedAt: "2026-01-01T00:00:00Z",
};

export default function Page() {
  return (
    <div className="p-8">
      <Suspense>
        <AddToCart product={product as never} />
      </Suspense>
    </div>
  );
}
