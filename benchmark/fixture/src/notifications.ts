import { identify } from "@resolve-errors/runtime";

const TEMPLATES: Record<string, string> = {
  "order-confirmation": "Hi {email}, thanks for order {orderId}. Total: {total}.",
  "order-cancelled": "Hi {email}, order {orderId} was cancelled. {refund} will be refunded.",
  "order-shipped": "Hi {email}, order {orderId} is on its way via {carrier}.",
};

export const outbox: { to: string; body: string }[] = [];

export function renderTemplate(name: string, vars: Record<string, string | number>): string {
  const template = TEMPLATES[name];
  if (template === undefined) {
    throw identify(new Error("Unknown email template"), "SHOP-AA66AC68");
  }
  return template.replace(/\{(\w+)\}/g, (_, key: string) => {
    const value = vars[key];
    if (value === undefined) {
      throw identify(new Error("Missing template variable"), "SHOP-69E47A91");
    }
    return String(value);
  });
}

export function sendEmail(to: string, template: string, vars: Record<string, string | number>): void {
  outbox.push({ to, body: renderTemplate(template, vars) });
}
