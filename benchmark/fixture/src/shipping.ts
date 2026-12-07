import { identify } from "@resolve-errors/runtime";

export interface Address {
  name: string;
  line1: string;
  city: string;
  postalCode: string;
  country: string;
  region?: string;
}

interface Carrier {
  name: string;
  countries: string[];
  maxWeightGrams: number;
  baseCents: number;
  perKgCents: number;
}

const CARRIERS: Carrier[] = [
  { name: "parcelpost", countries: ["US"], maxWeightGrams: 20_000, baseCents: 599, perKgCents: 150 },
  { name: "northern", countries: ["CA"], maxWeightGrams: 15_000, baseCents: 899, perKgCents: 220 },
  { name: "eurolink", countries: ["DE", "FR", "GB"], maxWeightGrams: 10_000, baseCents: 1099, perKgCents: 300 },
];

const POSTAL_PATTERNS: Record<string, RegExp> = {
  US: /^\d{5}(-\d{4})?$/,
  CA: /^[A-Z]\d[A-Z] ?\d[A-Z]\d$/i,
  DE: /^\d{5}$/,
  FR: /^\d{5}$/,
  GB: /^[A-Z]{1,2}\d[A-Z\d]? ?\d[A-Z]{2}$/i,
};

export function validatePostalCode(address: Address): void {
  const pattern = POSTAL_PATTERNS[address.country];
  if (!pattern || !pattern.test(address.postalCode.trim())) {
    throw identify(new Error("Invalid postal code"), "SHOP-99F1A408");
  }
}

export function carrierFor(country: string): Carrier {
  const carrier = CARRIERS.find((c) => c.countries.includes(country.toUpperCase()));
  if (!carrier) {
    throw identify(new Error("Unsupported destination country"), "SHOP-DFDE67FD");
  }
  return carrier;
}

/** Shipping price in USD cents. Orders of 7500 USD cents or more ship free in the US. */
export function quoteShipping(address: Address, weightGrams: number, subtotalUsdCents: number): number {
  const carrier = carrierFor(address.country);
  validatePostalCode(address);
  if (weightGrams > carrier.maxWeightGrams) {
    throw identify(new RangeError("Parcel exceeds carrier weight limit"), "SHOP-16A3D78C");
  }
  if (carrier.name === "parcelpost" && subtotalUsdCents >= 7500) {
    return 0;
  }
  const kg = Math.ceil(weightGrams / 1000);
  return carrier.baseCents + kg * carrier.perKgCents;
}
