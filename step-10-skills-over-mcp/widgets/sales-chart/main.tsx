import type { ReactNode } from "react";
import { createRoot } from "react-dom/client";
import "../shared/base.css";
import "./styles.css";
import { useWidgetConnection } from "../shared/use-widget";
import {
  cellText,
  formatDecimal,
  formatInteger,
  resultText,
  toFiniteNumber,
} from "../shared/text";

type SummaryGroup = "month" | "product" | "customer";
type SummaryCell = string | number | null;
type SummaryRow = Record<string, SummaryCell>;

type SummaryPayload = {
  group: SummaryGroup;
  columns: string[];
  rows: SummaryRow[];
  rowCount: number;
  truncated: boolean;
};

const GROUP_META: Record<
  SummaryGroup,
  {
    title: string;
    subtitle: string;
    labelKey: string;
    valueKey: string;
  }
> = {
  month: {
    title: "Monthly revenue",
    subtitle: "Revenue by month, oldest first",
    labelKey: "month",
    valueKey: "revenue",
  },
  product: {
    title: "Top products",
    subtitle: "Top 10 products by revenue",
    labelKey: "product",
    valueKey: "revenue",
  },
  customer: {
    title: "Top customers",
    subtitle: "Top 10 customers by revenue",
    labelKey: "customer",
    valueKey: "revenue",
  },
};

function parseSummaryPayload(value: unknown): SummaryPayload | null {
  if (!value || typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  if (
    record.group !== "month" &&
    record.group !== "product" &&
    record.group !== "customer"
  ) {
    return null;
  }
  if (!Array.isArray(record.columns) || !Array.isArray(record.rows)) return null;
  if (!record.columns.every((column) => typeof column === "string")) return null;

  const rows: SummaryRow[] = [];
  for (const raw of record.rows) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    const row: SummaryRow = {};
    for (const [key, cell] of Object.entries(raw as Record<string, unknown>)) {
      if (
        cell !== null &&
        typeof cell !== "string" &&
        typeof cell !== "number"
      ) {
        return null;
      }
      row[key] = cell;
    }
    rows.push(row);
  }

  return {
    group: record.group,
    columns: record.columns,
    rows,
    rowCount: typeof record.rowCount === "number" ? record.rowCount : rows.length,
    truncated: record.truncated === true,
  };
}

const MONTH_NAMES = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
];

function shortMonth(raw: string): string {
  const match = /^(\d{4})-(\d{2})$/.exec(raw);
  if (!match) return raw;
  const month = MONTH_NAMES[Number(match[2]) - 1];
  return month ? `${month} ${match[1].slice(2)}` : raw;
}

function secondaryText(group: SummaryGroup, row: SummaryRow): string {
  if (group === "month") {
    const orders = formatInteger(row.orders);
    return `${orders} order${orders === "1" ? "" : "s"}`;
  }
  if (group === "product") {
    const parts: string[] = [];
    const category = cellText(row.category);
    if (category) parts.push(category);
    const units = formatInteger(row.units);
    parts.push(`${units} unit${units === "1" ? "" : "s"}`);
    return parts.join(" · ");
  }
  const parts: string[] = [];
  const orders = formatInteger(row.orders);
  if (orders) parts.push(`${orders} order${orders === "1" ? "" : "s"}`);
  const email = cellText(row.email);
  if (email) parts.push(email);
  return parts.join(" · ");
}

function amountsOf(rows: SummaryRow[], key: string): number[] {
  return rows.map((row) => Math.max(0, toFiniteNumber(row[key]) ?? 0));
}

function MonthlyRevenueChart({ rows }: { rows: SummaryRow[] }) {
  const amounts = amountsOf(rows, "revenue");
  const max = Math.max(0, ...amounts);

  return (
    <figure className="chart-figure">
      <ol className="columns" aria-label="Monthly revenue by month">
        {rows.map((row, index) => {
          const amount = amounts[index] ?? 0;
          const height = max > 0 ? (amount > 0 ? Math.max(2, (amount / max) * 100) : 0) : 0;
          const rawMonth = cellText(row.month);
          const revenue = formatDecimal(row.revenue);
          const orders = formatInteger(row.orders);
          return (
            <li
              className="column"
              key={`${rawMonth}-${index}`}
              title={`${rawMonth}: ${revenue} revenue, ${orders} orders`}
            >
              <div className="column__plot" aria-hidden="true">
                <div className="column__bar" style={{ height: `${height}%` }} />
              </div>
              <span className="column__label" aria-hidden="true">
                {shortMonth(rawMonth)}
              </span>
              <span className="sr-only">
                {rawMonth}: revenue {revenue}, {orders} orders
              </span>
            </li>
          );
        })}
      </ol>
      {max > 0 ? (
        <figcaption className="muted chart-caption">
          Highest month: {formatDecimal(max)} revenue
        </figcaption>
      ) : null}
    </figure>
  );
}

function HorizontalBarChart({
  group,
  rows,
}: {
  group: SummaryGroup;
  rows: SummaryRow[];
}) {
  const meta = GROUP_META[group];
  const amounts = amountsOf(rows, meta.valueKey);
  const max = Math.max(0, ...amounts);

  return (
    <ol className="bar-list" aria-label={meta.title}>
      {rows.map((row, index) => {
        const label = cellText(row[meta.labelKey]) || "—";
        const secondary = secondaryText(group, row);
        const amount = amounts[index] ?? 0;
        const width = max > 0 ? (amount > 0 ? Math.max(2, (amount / max) * 100) : 0) : 0;
        return (
          <li className="bar-row" key={`${label}-${index}`}>
            <div className="bar-row__head">
              <span className="bar-row__rank" aria-hidden="true">
                {index + 1}
              </span>
              <span className="bar-row__label">
                <span className="bar-row__name">{label}</span>
                {secondary ? (
                  <span className="bar-row__meta">{secondary}</span>
                ) : null}
              </span>
              <span className="bar-row__value">
                {formatDecimal(row[meta.valueKey])}
              </span>
            </div>
            <div className="bar-row__track" aria-hidden="true">
              <div className="bar-row__fill" style={{ width: `${width}%` }} />
            </div>
          </li>
        );
      })}
    </ol>
  );
}

function MonthlyDataTable({ rows }: { rows: SummaryRow[] }) {
  return (
    <details className="data-details">
      <summary>View data table</summary>
      <div className="data-table-wrap">
        <table>
          <caption className="sr-only">Monthly revenue and orders</caption>
          <thead>
            <tr>
              <th scope="col">Month</th>
              <th scope="col" className="num">
                Orders
              </th>
              <th scope="col" className="num">
                Revenue
              </th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row, index) => (
              <tr key={`${cellText(row.month)}-${index}`}>
                <th scope="row">{cellText(row.month)}</th>
                <td className="num">{formatInteger(row.orders)}</td>
                <td className="num">{formatDecimal(row.revenue)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </details>
  );
}

function SalesChartApp() {
  const { isConnected, connectionError, toolResult, cancelReason, safeAreaStyle } =
    useWidgetConnection("SalesChart");

  const payload =
    toolResult && !toolResult.isError
      ? parseSummaryPayload(toolResult.structuredContent)
      : null;
  const meta = payload ? GROUP_META[payload.group] : null;

  let content: ReactNode;

  if (connectionError) {
    content = (
      <p className="notice notice--error" role="alert">
        Could not connect to the chat host: {connectionError.message}
      </p>
    );
  } else if (!toolResult && cancelReason) {
    content = (
      <p className="notice notice--error" role="alert">
        {cancelReason}
      </p>
    );
  } else if (!toolResult) {
    content = (
      <p className="muted" role="status">
        {isConnected ? "Waiting for sales data…" : "Connecting…"}
      </p>
    );
  } else if (toolResult.isError) {
    content = (
      <p className="notice notice--error" role="alert">
        {resultText(toolResult) || "Could not build the sales summary."}
      </p>
    );
  } else if (!payload || !meta) {
    content = (
      <p className="notice notice--error" role="alert">
        This result did not include chart data.
      </p>
    );
  } else if (payload.rows.length === 0) {
    content = (
      <p className="empty" role="status">
        No sales data to chart yet.
      </p>
    );
  } else {
    content = (
      <>
        {payload.group === "month" ? (
          <MonthlyRevenueChart rows={payload.rows} />
        ) : (
          <HorizontalBarChart group={payload.group} rows={payload.rows} />
        )}
        {payload.group === "month" ? (
          <MonthlyDataTable rows={payload.rows} />
        ) : null}
        {payload.truncated ? (
          <p className="widget__footnote">
            {payload.group === "month"
              ? "Showing the most recent 24 months."
              : "Showing a truncated summary."}
          </p>
        ) : null}
      </>
    );
  }

  return (
    <main className="widget" style={safeAreaStyle}>
      <header className="widget__header">
        <h1 className="widget__title">{meta ? meta.title : "Sales summary"}</h1>
        {meta && payload ? (
          <p className="widget__subtitle">
            {meta.subtitle} · {formatInteger(payload.rows.length)} row
            {payload.rows.length === 1 ? "" : "s"}
          </p>
        ) : null}
      </header>
      {content}
    </main>
  );
}

const root = document.getElementById("root");
if (!root) throw new Error("Widget root element was not found.");

createRoot(root).render(<SalesChartApp />);
