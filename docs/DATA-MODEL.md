# Initial multi-shop data model

All documents are scoped by a stable `shopId`. Never trust a shop ID supplied by the browser without comparing it to the authenticated user's server-controlled profile.

## Root collections

- `shops/{shopId}`: shop identity and settings. Created through trusted administration.
- `users/{uid}`: trusted access profile: `shopId`, `role` (`owner`, `manager`, `cashier`), `active`. Client writes are denied.

## Per-shop collections

- `shops/{shopId}/products/{productId}`: sale-facing product fields only (name, barcode, selling price, stock representation after inventory design is approved). Never include cost or profit fields here.
- `shops/{shopId}/products/{productId}/financials/{recordId}`: manager-only cost and margin data.
- `shops/{shopId}/sales/{saleId}`: sale header and item snapshot. Each sale records `cashierUid` and `shopId`. Cashiers read only their own sales; managers read the shop's sales.

## Not implemented yet

Inventory movements, supplier purchases, customer balances, returns, audit log, shifts, receipts, and reporting require explicit schemas and tests before implementation. Do not write these records ad hoc from the client.
