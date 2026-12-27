import type { WidgetToolResult } from "./use-widget";

/** Joins the text blocks of a tool result, which is also the host's text fallback. */
export function resultText(result: WidgetToolResult | null | undefined): string {
  if (!result) return "";
  return (result.content ?? [])
    .filter((block) => block.type === "text" && typeof block.text === "string")
    .map((block) => block.text as string)
    .join("\n")
    .trim();
}

/** Converts a string or number from a tool result into a finite number, or null. */
export function toFiniteNumber(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value !== "string") return null;
  const cleaned = value.replace(/,/g, "").trim();
  if (!cleaned) return null;
  const parsed = Number(cleaned);
  return Number.isFinite(parsed) ? parsed : null;
}

/** Displays a cell value as plain text without inventing data for null cells. */
export function cellText(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return value;
  if (typeof value === "number") return Number.isFinite(value) ? String(value) : "";
  return "";
}

/** Formats a money-like value with two decimal places and no assumed currency. */
export function formatDecimal(value: unknown): string {
  const number = toFiniteNumber(value);
  if (number === null) return cellText(value);
  return new Intl.NumberFormat(undefined, {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(number);
}

/** Formats a whole-number count. */
export function formatInteger(value: unknown): string {
  const number = toFiniteNumber(value);
  if (number === null) return cellText(value);
  return new Intl.NumberFormat(undefined, { maximumFractionDigits: 0 }).format(number);
}
