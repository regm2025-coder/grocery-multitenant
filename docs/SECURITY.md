# Security baseline

## Current state

These rules are a conservative starting point for review and Emulator testing. They are **not deployed** to the Firebase production project.

- A user's role, shop assignment, and active status live in `/users/{uid}`.
- Client-side writes to user profiles are denied. Provision these records only through a trusted administrative process.
- A cashier can read only sales whose `cashierUid` equals their own UID.
- Cashier sale creation is restricted to an allowlist of fields.
- Product cost and margin data must never be stored in sale-facing product documents. Put it in `products/{productId}/financials/{recordId}`, which is manager-only.
- Shop creation and shop metadata writes are denied from clients.
- Unknown paths are denied.

## Important limitations to resolve before production

1. Firestore rules cannot hide selected fields within a readable document. Keep cost, purchase price, margin, and profit in separate manager-only documents.
2. The current sale rule does not decrement inventory. Do not treat this baseline as a complete POS workflow. Stock reservation/decrement needs an atomic transaction design and Emulator tests that prove no overselling or forged totals.
3. Client SDKs cannot safely grant custom claims or create privileged users. Do not ship a browser-side "create manager/cashier" flow that attempts to grant roles. Provision accounts through a trusted Admin SDK environment. No service-account key may be placed in browser code or committed to Git.
4. The current cashier sale rule validates ownership and basic shape, but does not yet prove that item prices, totals, discounts, or stock quantities are correct. A trusted backend or a carefully constrained rules/transaction design is required before live sales.
5. Updates and deletes to sales are denied. Refunds and corrections need append-only, audited records.
6. Keep Firebase Authentication Email/Password enabled. The app may present shop code + username + password, but username resolution must use a trusted design; never expose a collection that maps usernames to email addresses.

## Release gates

- Run automated Firestore Emulator rules tests.
- Test cross-shop reads and writes for every collection.
- Test cashier access to cost/profit data (must fail).
- Test cashier access to another cashier's sales (must fail).
- Test role escalation and shop reassignment from client (must fail).
- Test concurrent sales and stock boundaries.
- Review indexes, data validation, and recovery procedures.
- Obtain explicit approval before deploying rules or migrating any real data.
