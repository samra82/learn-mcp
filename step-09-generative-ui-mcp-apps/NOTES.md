# Step 09 notes: Generative UI with MCP Apps

Live server: https://learn-mcp-step-09.stockroomsamra.workers.dev/mcp
Route: On my own

## What I built and how to run it

Step 9 adds interactive React widgets to the step 8 MCP server, served as self-contained `ui://` resources and linked to tools with `@modelcontextprotocol/ext-apps`.

- `widgets/orders-table/` renders `list_orders` results in an OrdersTable widget: order id, date, customer, line count and total, with loading, empty, error and next-page states.
- `widgets/sales-chart/` renders `get_sales_summary` results in a SalesChart widget: monthly revenue columns, top products and top customers as horizontal bars, plus a data table.
- `widgets/order-form/` renders an OrderForm widget linked to `open_order_form` and `create_order`; the form calls `create_order` through the host, shows the saved order, and can open a fresh form again.
- `widgets/shared/` holds the host-connection hook, result/text helpers and shared CSS using host CSS variables with `light-dark()` fallbacks.
- `scripts/build-widgets.mjs` bundles each widget into self-contained HTML before dev, build, deploy, test and typecheck.
- `src/widgets.ts` registers the three widget resources as `ui://stockroom/*.html`.
- `src/sales.ts` switches `list_orders`, `get_sales_summary`, `create_order` and `open_order_form` to `registerAppTool` with `_meta.ui.resourceUri`.
- `src/index.ts` explains the widget tools in the server instructions so the model chooses table, chart or form from the request.

Commands, from inside `step-09-generative-ui-mcp-apps/`:

```bash
npm install
npm run build:widgets
npm run typecheck
npm test
npm run dev
npm run deploy
```

## My decisions

- **Self-contained bundles only.** Every widget is inlined into one HTML file with no external script or stylesheet, so it works under the host CSP and renders in Claude and ChatGPT.
- **Standard MCP Apps APIs only.** I used `@modelcontextprotocol/ext-apps` React hooks and `registerAppTool`/`registerAppResource`, with no Claude-specific or ChatGPT-specific APIs.
- **Host theming and safe areas.** `useHostStyles` applies host CSS variables, theme and fonts; safe-area insets become CSS variables on the widget wrapper.
- **Tenant isolation stays server-side.** Widgets contain no company data; data comes from tool results, and `create_order` runs through the same tenant checks as before.
- **Added `open_order_form`.** It gives the model a side-effect-free way to show a blank form when the user asks for one, while `create_order` remains the write path.

## Tenant isolation

- The three widget resources are static and identical for every company; they carry no business data.
- `test/tenancy/isolation.spec.ts` checks that `resources/list` exposes only the three static UI resources and that guessed note/resource URIs are refused.
- All sales tools still take no company or user id, and cross-tenant tests remain in the suite.

## Tests and deployment

- `npm run typecheck` passes.
- `npm test`: **140 tests passed** across 12 files, including the widget resource and tool-link tests.
- `npm run build` passes.
- Deployed as `learn-mcp-step-09` at `https://learn-mcp-step-09.stockroomsamra.workers.dev/mcp`.

## Client testing

Screenshots will be saved in this folder after testing:

- `claude.png` — OrdersTable, SalesChart and OrderForm rendering in Claude.
- `chatgpt.png` — the same widgets rendering in ChatGPT.

Both clients should render the table, chart and form, apply host theming, and support the form's `create_order` callback.

## Reflection

- What I learned: how MCP Apps widgets render inside the chat, how tool results drive widget state, and how a widget can call a server tool back through the host.
- What was hard, and how I got past it: keeping the bundles self-contained and the React state in sync with host tool results; I solved it by using the shared connection hook and running typecheck and tests after each change.
- What I will learn next on my own: how widget behaviour differs between Claude and ChatGPT, and how to improve form validation and chart accessibility.