# VORTEX STORE security rollout

This branch hardens deposits, purchases, reseller administration, catalog writes, and the Owner Studio authorization flow.

## Files
- `supabase/migrations/202612260001_deposit_hardening.sql`
- `supabase/migrations/202612260002_sales_and_purchase_security.sql`
- `supabase/migrations/202612260003_owner_auth_rate_limit.sql`
- `supabase/functions/verify-deposit/index.ts`
- `supabase/functions/owner-catalog/index.ts`
- `supabase/functions/owner-auth/index.ts`

## Required rollout — do not skip steps
1. Back up the Supabase project.
2. In Supabase SQL Editor, apply migrations `202612260001_deposit_hardening.sql`, `202612260002_sales_and_purchase_security.sql`, then `202612260003_owner_auth_rate_limit.sql`.
3. Confirm both migrations completed and verify the resulting policies, grants, and RPC functions.
4. In Supabase Dashboard → Edge Functions → Secrets, set `VORTEX_OWNER_TOKEN` to a newly rotated, randomly generated secret of at least 32 characters. Do not reuse the old Owner token: its former browser-side hash was public. Never put the new token in website source, GitHub, or chat.
5. Deploy `owner-auth` with JWT verification disabled at the platform layer (`verify_jwt=false`); the function performs its own token check and calls the database-backed throttle (8 attempts per IP and 20 per token fingerprint per 15-minute window). Keep JWT verification enabled for `verify-deposit` and `owner-catalog`.
6. Deploy `owner-catalog` and `verify-deposit`.
7. Deploy the matching website frontend only after the database migrations and Edge Functions are ready.
8. Test the Owner token flow, catalog save, reseller approval/revocation, sales ledger, duplicate TXID rejection, wrong-network TXIDs, and successful test transactions before accepting real deposits.

## Deposit protection
- The deposit form calls `verify-deposit`; no browser-side deposit insert or balance credit is allowed.
- The function checks the selected chain, official USDT contract, receiving wallet, successful/confirmed transaction, and amount before calling the database credit RPC.
- The transaction hash is the deposits primary key, preventing a second credit for an already claimed TXID.
- Test with controlled testnet transactions before accepting real deposits. Mainnet deposit testing should use a small, known transaction only after all checks pass.

## Purchases and sales ledger
- The purchase RPC validates product/platform/panel/duration and server-side catalog pricing, locks the buyer wallet and inventory, consumes one key, debits the balance, and writes the sales ledger in one transaction.
- Per-user request UUIDs make retries idempotent.
- Client writes to wallet, role, inventory, and sales records are restricted. Profile bio remains user-editable.
- The migration grants the service role only the SELECT/INSERT/UPDATE rights needed by the privileged Owner profile and catalog upserts.

## Owner Studio — token-only flow
- The existing five-click logo gate and token prompt are preserved; no Owner email/password form is added.
- Token verification now runs only in the `owner-auth` Edge Function. The browser no longer contains a token hash or performs the authorization check.
- The endpoint uses an atomic Postgres rate-limit RPC with a 15-minute window; rate-limit state is shared across Edge Function instances and cannot be reset by restarting a worker.
- On valid token entry, the function provisions/updates the dedicated internal Owner Auth account, assigns the trusted `app_metadata.vortex_role=owner` claim, creates a one-time magic-link token hash, and returns it for the browser to exchange into a Supabase session. No email is sent and the user does not enter an email or password.
- The raw token must be stored only as the `VORTEX_OWNER_TOKEN` Edge Function secret. It must be randomly generated and at least 32 characters long.
- Browser-stored `role=owner` values are discarded on page load; a valid Supabase Owner session is required for protected operations.

## Current rollout status
- Code changes are on `security/deposit-hardening` and must remain unmerged until reviewed and tested.
- Production database migrations, Edge Functions, and the live website have not been deployed by this rollout.
- Do not merge or deploy until the Owner secret is configured privately and the end-to-end tests pass.
