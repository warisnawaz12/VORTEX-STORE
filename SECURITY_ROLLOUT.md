# VORTEX STORE deposit security rollout

This branch adds a server-side deposit verifier and an atomic database credit function.

## Files
- `supabase/migrations/202612260001_deposit_hardening.sql`
- `supabase/functions/verify-deposit/index.ts`

## Required rollout
1. Back up the Supabase project.
2. Run the SQL migration in Supabase SQL Editor.
3. Deploy the Edge Function named `verify-deposit`.
4. Confirm the function has the project-managed secrets `SUPABASE_URL`, `SUPABASE_ANON_KEY`, and `SUPABASE_SERVICE_ROLE_KEY`. Never put the service-role key in browser code or share it in chat.
5. The branch already routes the deposit form through `verify-deposit` and removes browser-side deposit inserts and balance crediting.
6. Test with testnet transactions before accepting real deposits.

## Scope note
The branch also moves purchases to a trusted database RPC and restricts client updates to profile bio only. Do not enable production until both migrations and both Edge Functions are deployed and the Owner Auth claim is configured.


## Sales and purchase security
- Apply `supabase/migrations/202612260002_sales_and_purchase_security.sql` after the deposit migration.
- Deploy `supabase/functions/owner-catalog`.
- Purchase RPC writes `store_orders` and atomically debits wallet/consumes inventory.
- Owner Studio sales history reads the ledger; owner authorization requires the Supabase Auth app_metadata claim `vortex_role=owner`.

## Owner authorization blocker — token-only Owner Studio

- The existing Owner Studio entry remains the five-click logo gate plus the user's token prompt.
- That browser-side SHA-256 comparison is only a visual gate; it is not server authorization. The hash in the public website source is also not a secret.
- The backend currently requires a trusted Supabase Auth JWT with `app_metadata.vortex_role = "owner"`. The existing token-only UI does not create that claim, so owner catalog writes, reseller approvals, and the all-sales ledger will be rejected.
- Do not deploy the migrations/functions as a completed production rollout until this mismatch is resolved.
- To preserve the token-only experience securely, rotate the current Owner token and configure its new verifier as a Supabase Edge Function secret. Then route owner-only catalog, reseller, and sales-ledger actions through server-side token verification. Never put the new token or verifier secret in website source, GitHub, or chat.
- No owner email/password login should be added unless the site owner explicitly changes that requirement.

Purchase requests also carry a per-selection idempotency UUID, so a network retry returns the already-created order instead of consuming a second key.
