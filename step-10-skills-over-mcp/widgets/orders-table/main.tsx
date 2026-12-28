import type { ReactNode } from "react";
import { createRoot } from "react-dom/client";
import "../shared/base.css";
import "./styles.css";
import { useWidgetConnection } from "../shared/use-widget";
import { formatDecimal, formatInteger, resultText } from "../shared/text";

type Order = {
  orderId: string;
  orderDate: string;
  customerId: string;
  customer: string;
  lineCount: number;
  total: string;
};

type OrdersPayload = {
  orders: Order[];
  returned: number;
  limit: number;
  nextCursor: string | null;
};

// The widget renders data from the tool result, so check the shape before
// trusting it. The server's outputSchema enforces the same contract.
function parseOrdersPayload(value: unknown): OrdersPayload | null {
  if (!value || typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  if (!Array.isArray(record.orders)) return null;

  const orders: Order[] = [];
  for (const raw of record.orders) {
    if (!raw || typeof raw !== "object") return null;
    const order = raw as Record<string, unknown>;
    if (
      typeof order.orderId !== "string" ||
      typeof order.orderDate !== "string" ||
      typeof order.customerId !== "string" ||
      typeof order.customer !== "string" ||
      typeof order.lineCount !== "number" ||
      !Number.isFinite(order.lineCount) ||
      typeof order.total !== "string"
    ) {
      return null;
    }
    orders.push({
      orderId: order.orderId,
      orderDate: order.orderDate,
      customerId: order.customerId,
      customer: order.customer,
      lineCount: order.lineCount,
      total: order.total,
    });
  }

  return {
    orders,
    returned: typeof record.returned === "number" ? record.returned : orders.length,
    limit: typeof record.limit === "number" ? record.limit : orders.length,
    nextCursor: typeof record.nextCursor === "string" ? record.nextCursor : null,
  };
}

function OrdersTableApp() {
  const { isConnected, connectionError, toolResult, cancelReason, safeAreaStyle } =
    useWidgetConnection("OrdersTable");

  const payload =
    toolResult && !toolResult.isError
      ? parseOrdersPayload(toolResult.structuredContent)
      : null;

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
        {isConnected ? "Waiting for order data…" : "Connecting…"}
      </p>
    );
  } else if (toolResult.isError) {
    content = (
      <p className="notice notice--error" role="alert">
        {resultText(toolResult) || "Could not list orders."}
      </p>
    );
  } else if (!payload) {
    content = (
      <p className="notice notice--error" role="alert">
        This result did not include order data.
      </p>
    );
  } else if (payload.orders.length === 0) {
    content = (
      <p className="empty" role="status">
        No orders match these filters.
      </p>
    );
  } else {
    content = (
      <>
        <div className="table-wrap">
          <table className="orders-table">
            <caption className="sr-only">
              Orders for your company, newest first
            </caption>
            <thead>
              <tr>
                <th scope="col">Order</th>
                <th scope="col">Date</th>
                <th scope="col">Customer</th>
                <th scope="col" className="num">
                  Lines
                </th>
                <th scope="col" className="num">
                  Total
                </th>
              </tr>
            </thead>
            <tbody>
              {payload.orders.map((order) => (
                <tr key={order.orderId}>
                  <th scope="row" className="order-id">
                    {order.orderId}
                  </th>
                  <td className="nowrap">
                    <time dateTime={order.orderDate}>{order.orderDate}</time>
                  </td>
                  <td>
                    <span className="customer-name">{order.customer}</span>
                    <span className="customer-id">{order.customerId}</span>
                  </td>
                  <td className="num">{formatInteger(order.lineCount)}</td>
                  <td className="num total">{formatDecimal(order.total)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {payload.nextCursor ? (
          <p className="widget__footnote">
            More orders match. Ask Claude to show the next page.
          </p>
        ) : null}
      </>
    );
  }

  return (
    <main className="widget" style={safeAreaStyle}>
      <header className="widget__header">
        <h1 className="widget__title">Orders</h1>
        {payload && payload.orders.length > 0 ? (
          <p className="widget__subtitle">
            Showing {formatInteger(payload.orders.length)} order
            {payload.orders.length === 1 ? "" : "s"}
          </p>
        ) : null}
      </header>
      {content}
    </main>
  );
}

const root = document.getElementById("root");
if (!root) throw new Error("Widget root element was not found.");

createRoot(root).render(<OrdersTableApp />);
