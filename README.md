# Grocery Multitenant POS

A multi-shop grocery point-of-sale application built around Firebase Authentication and Cloud Firestore.

## Project status

This repository currently contains the initial security and data-model foundation. It is not yet a complete cashier application and its Firestore rules have **not** been deployed to production.

## Non-negotiable design rules

- Every employee belongs to exactly one shop.
- Shop data is isolated by `shopId`.
- Cashiers cannot read cost prices, margins, or profit.
- Cost and margin data must be stored separately from sale-facing product documents.
- Cashiers can read only their own sales.
- Roles and shop assignments are provisioned by trusted administration, never by client-side self-registration.
- The legacy grocery application and its Firebase project remain untouched.

## Repository layout

- `firestore.rules`: deny-by-default starting rules.
- `firebase.json`: Firestore Emulator configuration.
- `tests/rules.test.js`: initial authorization tests.
- `docs/DATA-MODEL.md`: initial collection layout.
- `docs/SECURITY.md`: security limitations and release gates.

## Run locally

Requires Node.js and Java for the Firebase Emulator.

```bash
npm install
npm test
```

The test command starts the Firestore Emulator and runs the rules tests.

## Important

The current rules are intentionally incomplete for live point-of-sale use. In particular, inventory decrement, price/total verification, safe username-to-authentication resolution, trusted account provisioning, refunds, and audit records must be designed and tested before production. Do not deploy rules or connect real customer data until those release gates are satisfied and explicitly approved.
