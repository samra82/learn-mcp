# Step 06 notes: Production Data Tools on Neon

Live server: https://learn-mcp-step-06.stockroomsamra.workers.dev/mcp


## What I built and how to run it

Step 6 adds paginated order listing, sales summaries by month/product/customer, and transactional order creation to the Step 5 server. The Worker connects to the `step-06` Neon branch through Hyperdrive; the local development binding uses `step-06-dev`.

From this folder, install dependencies with `npm install`, start locally with `npm run dev`, run tests with `npm test`, and check types with `npm run typecheck`.

## My decisions

- Hyperdrive query caching is disabled so cached query results cannot cross tenant boundaries.
- Order creation is only run after confirming the customer, products, quantities, date, and price. `create_order` copies the current catalog price into each order line in the same transaction.
- I did not create an order during the read-only preview because the available tools could not map product ID `P-01` to a catalog price before confirmation.

## Deployment and tenant checks

- The production `step-06` branch already had migrations 001-006 recorded; the migration runner verified them and reported no new migrations.
- The Worker deployed as `learn-mcp-step-06`. An unauthenticated request to `/mcp` returned 401, as expected for this authenticated server.
- Hyperdrive points to the `step-06` branch as `app_connector`, and its configuration has caching disabled.
- `npm test` passed: 55 tests across 5 files. `npm run typecheck` passed.
- The tests cover forced RLS policies, tenant-scoped tool results, cross-tenant read/write attempts, and an explicit static regression check for a business query missing its outer `org_id = $1` filter. The static check catches that missing filter; RLS alone would still hide another company's rows. I have not recorded a manual mutation run that temporarily breaks a policy or moves a query outside `forTenant`.

## Client testing

- In Claude, `whoami` identified my signed-in company as `fa900c87-3dff-4a10-92f9-a3c20deed80b` with the admin role.
- With the seeded sales data, customer `C-01` was identified as Northside Mini Mart, with three existing orders totaling 734.80.
- A read-only order preview did not call `create_order`. The model could infer unit prices for products included in the top-ten product summary by dividing revenue by units, and `price_check` returned no mismatches. The summary did not include product IDs, so it could not establish which listed product was `P-01`; no order was created.
- The Claude and ChatGPT conversations record the authenticated order paging, sales summaries, and order confirmation flow:
  - [Claude conversation](https://claude.ai/share/1396b691-be9d-4e95-9ef2-a46cfaf39676-claude)
  - [ChatGPT conversation](https://chatgpt.com/share/6b253f5c-a748-83ee-8ff8-ea5a3c5ad65e-chatgpt)
- After explicit confirmation in both clients, two matching orders were created for C-01, P-01, quantity 1, dated 2026-12-18. P-01 is Almond Croissant at 2.80 per unit; each order total is 2.80. Order IDs: `ORD-2269AC83D372` and `ORD-2EACA711BA25` (which ID belongs to which client was not established).
- `claude.png` and `chatgpt.png` show successful `create_order` calls for C-01/P-01 with quantity 1, unit price 2.80 and total 2.80. `claude-paging.png` and `chatgpt-paging.png` show two `list_orders` pages with cursor use in each client.
- `sales-summary-consistency.png` is additional evidence showing matching monthly, product and customer summaries with no revenue discrepancy.


## Reflection

- What I learned: I learned to handle difrent branches in the neon database and also did practically use diffrent branches for the develoment and production ||learned the working of app connector and how the parent and child branch connects each
- What was hard, and how I got past it: for me when AI is saying about cloudfare and the setting of hyperdrive and all of their connection are messey but i learned along the way [like go with the flow]
- What I will learn next on my own: Definetly will explore hyperdrive in depth and RLS 
