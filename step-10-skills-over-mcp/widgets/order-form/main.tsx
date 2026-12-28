import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import "../shared/base.css";
import "./styles.css";
import {
  useWidgetConnection,
  type WidgetToolResult,
} from "../shared/use-widget";
import { formatDecimal, formatInteger, resultText } from "../shared/text";

type CreatedOrderItem = {
  productId: string;
  product: string;
  quantity: number;
  unitPrice: string;
};

type CreatedOrder = {
  orderId: string;
  orderDate: string;
  customerId: string;
  customer: string;
  items: CreatedOrderItem[];
  total: string;
};

type LineDraft = {
  key: number;
  productId: string;
  quantity: string;
};

type CreateOrderArgs = {
  customerId: string;
  orderDate?: string;
  items: Array<{ productId: string; quantity: number }>;
};

function parseCreatedOrder(value: unknown): CreatedOrder | null {
  if (!value || typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  if (
    typeof record.orderId !== "string" ||
    typeof record.orderDate !== "string" ||
    typeof record.customerId !== "string" ||
    typeof record.customer !== "string" ||
    typeof record.total !== "string" ||
    !Array.isArray(record.items)
  ) {
    return null;
  }

  const items: CreatedOrderItem[] = [];
  for (const raw of record.items) {
    if (!raw || typeof raw !== "object") return null;
    const item = raw as Record<string, unknown>;
    if (
      typeof item.productId !== "string" ||
      typeof item.product !== "string" ||
      typeof item.quantity !== "number" ||
      !Number.isFinite(item.quantity) ||
      typeof item.unitPrice !== "string"
    ) {
      return null;
    }
    items.push({
      productId: item.productId,
      product: item.product,
      quantity: item.quantity,
      unitPrice: item.unitPrice,
    });
  }

  return {
    orderId: record.orderId,
    orderDate: record.orderDate,
    customerId: record.customerId,
    customer: record.customer,
    items,
    total: record.total,
  };
}

function parseOrderArgs(value: Record<string, unknown> | null): {
  customerId: string;
  orderDate: string;
  lines: Array<{ productId: string; quantity: string }>;
} | null {
  if (!value) return null;
  const customerId = typeof value.customerId === "string" ? value.customerId : "";
  const orderDate = typeof value.orderDate === "string" ? value.orderDate : "";
  const lines: Array<{ productId: string; quantity: string }> = [];

  if (Array.isArray(value.items)) {
    for (const raw of value.items) {
      if (!raw || typeof raw !== "object") continue;
      const item = raw as Record<string, unknown>;
      const productId = typeof item.productId === "string" ? item.productId : "";
      const quantity =
        typeof item.quantity === "number" && Number.isFinite(item.quantity)
          ? String(item.quantity)
          : typeof item.quantity === "string"
            ? item.quantity
            : "1";
      if (productId || lines.length === 0) lines.push({ productId, quantity });
    }
  }

  if (!customerId && !orderDate && lines.length === 0) return null;
  return { customerId, orderDate, lines };
}

function buildOrderArgs(
  customerId: string,
  orderDate: string,
  lines: LineDraft[],
): { args: CreateOrderArgs } | { error: string } {
  const customer = customerId.trim();
  if (!customer) return { error: "Enter a customer ID." };

  const date = orderDate.trim();
  if (date && !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    return { error: "Enter the order date as YYYY-MM-DD." };
  }
  if (lines.length === 0) return { error: "Add at least one item." };

  const items: Array<{ productId: string; quantity: number }> = [];
  const seen = new Set<string>();
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]!;
    const productId = line.productId.trim();
    if (!productId) return { error: `Enter a product ID for item ${index + 1}.` };
    if (seen.has(productId)) {
      return {
        error: `Product ${productId} appears more than once. Combine repeats into one item.`,
      };
    }
    seen.add(productId);
    const quantity = Number(line.quantity);
    if (!Number.isInteger(quantity) || quantity < 1 || quantity > 10000) {
      return {
        error: `Quantity for ${productId} must be a whole number from 1 to 10000.`,
      };
    }
    items.push({ productId, quantity });
  }

  return {
    args: {
      customerId: customer,
      ...(date ? { orderDate: date } : {}),
      items,
    },
  };
}

function lineTotal(unitPrice: string, quantity: number): string | null {
  const cents = Math.round(Number(unitPrice) * 100);
  if (!Number.isFinite(cents)) return null;
  return ((cents * quantity) / 100).toFixed(2);
}

function OrderFormApp() {
  const {
    app,
    isConnected,
    connectionError,
    toolResult,
    toolInput,
    cancelReason,
    safeAreaStyle,
  } = useWidgetConnection("OrderForm");

  const nextKey = useRef(1);
  const [customerId, setCustomerId] = useState("");
  const [orderDate, setOrderDate] = useState("");
  const [lines, setLines] = useState<LineDraft[]>([
    { key: 0, productId: "", quantity: "1" },
  ]);
  const [formError, setFormError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [formOpen, setFormOpen] = useState(false);
  const [submittedOrder, setSubmittedOrder] = useState<CreatedOrder | null>(null);

  // Prefill from the tool arguments the model sent, if any.
  useEffect(() => {
    const parsed = parseOrderArgs(toolInput);
    if (!parsed) return;
    setCustomerId(parsed.customerId);
    setOrderDate(parsed.orderDate);
    setLines(
      parsed.lines.length > 0
        ? parsed.lines.map((line) => ({
            key: nextKey.current++,
            productId: line.productId,
            quantity: line.quantity,
          }))
        : [{ key: nextKey.current++, productId: "", quantity: "1" }],
    );
  }, [toolInput]);

  // A new result from the host replaces any local success or error view.
  useEffect(() => {
    if (!toolResult) return;
    setFormOpen(false);
    setSubmittedOrder(null);
    setFormError(null);
    setSubmitting(false);
  }, [toolResult]);

  const hostOrder =
    toolResult && !toolResult.isError
      ? parseCreatedOrder(toolResult.structuredContent)
      : null;
  const hostError = toolResult?.isError
    ? resultText(toolResult) || "Could not create the order."
    : null;
  const activeOrder = formOpen ? null : (submittedOrder ?? hostOrder);
  const showForm = activeOrder === null;
  const displayedError = formError ?? (showForm ? hostError : null);
  const displayedCancel =
    showForm && !toolResult && cancelReason ? cancelReason : null;

  function beginEditing() {
    setFormOpen(true);
    setFormError(null);
  }

  function updateLine(key: number, field: "productId" | "quantity", value: string) {
    beginEditing();
    setLines((current) =>
      current.map((line) => (line.key === key ? { ...line, [field]: value } : line)),
    );
  }

  function addLine() {
    beginEditing();
    setLines((current) => [
      ...current,
      { key: nextKey.current++, productId: "", quantity: "1" },
    ]);
  }

  function removeLine(key: number) {
    beginEditing();
    setLines((current) =>
      current.length <= 1
        ? current
        : current.filter((line) => line.key !== key),
    );
  }

  function startNewOrder() {
    setSubmittedOrder(null);
    setFormOpen(true);
    setFormError(null);
    setCustomerId("");
    setOrderDate("");
    setLines([{ key: nextKey.current++, productId: "", quantity: "1" }]);
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    beginEditing();

    const built = buildOrderArgs(customerId, orderDate, lines);
    if ("error" in built) {
      setFormError(built.error);
      return;
    }
    if (!app || !isConnected) {
      setFormError("Not connected to the chat host yet. Wait a moment and try again.");
      return;
    }

    setSubmitting(true);
    try {
      const response = await app.callServerTool({
        name: "create_order",
        arguments: built.args,
      });
      const result = response as unknown as WidgetToolResult;
      if (result.isError) {
        setFormError(resultText(result) || "Could not create the order.");
        return;
      }
      const created = parseCreatedOrder(result.structuredContent);
      if (!created) {
        setFormError(
          "The server returned an unexpected response. Check list_orders before retrying.",
        );
        return;
      }
      setSubmittedOrder(created);
      setFormOpen(false);
    } catch (error) {
      setFormError(
        error instanceof Error
          ? `Could not reach the server: ${error.message}`
          : "Could not reach the server. Try again.",
      );
    } finally {
      setSubmitting(false);
    }
  }

  let content: ReactNode;

  if (connectionError) {
    content = (
      <p className="notice notice--error" role="alert">
        Could not connect to the chat host: {connectionError.message}
      </p>
    );
  } else if (!isConnected && !toolResult) {
    content = (
      <p className="muted" role="status">
        Connecting…
      </p>
    );
  } else if (showForm) {
    content = (
      <form className="order-form" onSubmit={handleSubmit} noValidate>
        {displayedError ? (
          <p className="notice notice--error" role="alert">
            {displayedError}
          </p>
        ) : null}
        {displayedCancel ? (
          <p className="notice notice--error" role="alert">
            {displayedCancel}
          </p>
        ) : null}

        <div className="form-grid">
          <div className="field">
            <label htmlFor="customer-id">Customer ID</label>
            <input
              id="customer-id"
              name="customerId"
              type="text"
              value={customerId}
              onChange={(event) => {
                beginEditing();
                setCustomerId(event.target.value);
              }}
              placeholder="e.g. C-01"
              autoComplete="off"
              maxLength={50}
              required
              disabled={submitting}
            />
            <p className="field-hint">Use a customer ID from your company, such as C-01.</p>
          </div>
          <div className="field">
            <label htmlFor="order-date">
              Order date <span className="optional">(optional)</span>
            </label>
            <input
              id="order-date"
              name="orderDate"
              type="date"
              value={orderDate}
              onChange={(event) => {
                beginEditing();
                setOrderDate(event.target.value);
              }}
              disabled={submitting}
            />
            <p className="field-hint">Leave blank for today (UTC).</p>
          </div>
        </div>

        <fieldset className="items-fieldset" disabled={submitting}>
          <legend>Items</legend>
          <div className="line-head" aria-hidden="true">
            <span>Product ID</span>
            <span>Quantity</span>
            <span />
          </div>
          <div className="line-list">
            {lines.map((line, index) => (
              <div className="line-row" key={line.key}>
                <input
                  id={`product-${line.key}`}
                  type="text"
                  value={line.productId}
                  onChange={(event) =>
                    updateLine(line.key, "productId", event.target.value)
                  }
                  placeholder="e.g. P-01"
                  aria-label={`Product ID for item ${index + 1}`}
                  autoComplete="off"
                  maxLength={50}
                  required
                />
                <input
                  id={`quantity-${line.key}`}
                  type="number"
                  min={1}
                  max={10000}
                  step={1}
                  inputMode="numeric"
                  value={line.quantity}
                  onChange={(event) =>
                    updateLine(line.key, "quantity", event.target.value)
                  }
                  aria-label={`Quantity for item ${index + 1}`}
                  required
                />
                <button
                  type="button"
                  className="btn btn--ghost btn--small"
                  onClick={() => removeLine(line.key)}
                  disabled={lines.length <= 1 || submitting}
                  aria-label={`Remove item ${index + 1}`}
                >
                  Remove
                </button>
              </div>
            ))}
          </div>
          <button
            type="button"
            className="btn btn--ghost btn--small add-item"
            onClick={addLine}
            disabled={submitting || lines.length >= 50}
          >
            + Add item
          </button>
          <p className="field-hint">
            Products must belong to your company. The server copies each product&apos;s
            current catalog price.
          </p>
        </fieldset>

        <div className="form-actions">
          <button
            type="submit"
            className="btn btn--primary"
            disabled={submitting || !isConnected}
          >
            {submitting ? "Creating order…" : "Create order"}
          </button>
          <span className="field-hint">
            {isConnected
              ? "This saves a new order for your company."
              : "Connecting to the chat host…"}
          </span>
        </div>
      </form>
    );
  } else {
    const order = activeOrder!;
    content = (
      <section className="order-success" aria-labelledby="order-created-heading">
        <p className="notice notice--success" role="status">
          Order saved for your company.
        </p>
        <h2 id="order-created-heading" className="success-title">
          Order {order.orderId}
        </h2>
        <dl className="order-meta">
          <div>
            <dt>Customer</dt>
            <dd>
              {order.customer}
              <span className="customer-id">{order.customerId}</span>
            </dd>
          </div>
          <div>
            <dt>Order date</dt>
            <dd>
              <time dateTime={order.orderDate}>{order.orderDate}</time>
            </dd>
          </div>
          <div>
            <dt>Total</dt>
            <dd className="strong">{formatDecimal(order.total)}</dd>
          </div>
        </dl>

        <div className="table-wrap">
          <table className="order-lines">
            <caption className="sr-only">Items in order {order.orderId}</caption>
            <thead>
              <tr>
                <th scope="col">Product</th>
                <th scope="col" className="num">
                  Qty
                </th>
                <th scope="col" className="num">
                  Unit price
                </th>
                <th scope="col" className="num">
                  Line total
                </th>
              </tr>
            </thead>
            <tbody>
              {order.items.map((item) => (
                <tr key={item.productId}>
                  <th scope="row">
                    <span className="product-name">{item.product}</span>
                    <span className="product-id">{item.productId}</span>
                  </th>
                  <td className="num">{formatInteger(item.quantity)}</td>
                  <td className="num">{formatDecimal(item.unitPrice)}</td>
                  <td className="num">
                    {formatDecimal(
                      lineTotal(item.unitPrice, item.quantity) ?? "—",
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
            <tfoot>
              <tr>
                <th scope="row" colSpan={3}>
                  Total
                </th>
                <td className="num strong">{formatDecimal(order.total)}</td>
              </tr>
            </tfoot>
          </table>
        </div>

        <div className="form-actions">
          <button
            type="button"
            className="btn btn--primary"
            onClick={startNewOrder}
          >
            New order
          </button>
          <span className="field-hint">Opens a fresh form.</span>
        </div>
      </section>
    );
  }

  return (
    <main className="widget" style={safeAreaStyle}>
      <header className="widget__header">
        <h1 className="widget__title">Order form</h1>
        {activeOrder ? (
          <p className="widget__subtitle">
            {formatInteger(activeOrder.items.length)} item
            {activeOrder.items.length === 1 ? "" : "s"}
          </p>
        ) : (
          <p className="widget__subtitle">New order</p>
        )}
      </header>
      {content}
    </main>
  );
}

const root = document.getElementById("root");
if (!root) throw new Error("Widget root element was not found.");

createRoot(root).render(<OrderFormApp />);
