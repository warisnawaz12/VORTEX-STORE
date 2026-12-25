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
5. Update the website to call `verify-deposit` and stop inserting into `deposits` or changing `profiles.balance` from the browser.
6. Test with testnet transactions before accepting real deposits.

## Important scope note
The current storefront also writes profile balance from the browser during purchases. That must be moved to a trusted purchase/debit workflow before the profiles balance column can safely be made non-writable by users. This migration therefore hardens deposit recording and atomic crediting, but deliberately does not pretend the entire wallet/purchase system is finished.


## Sales and purchase security
- Apply `supabase/migrations/202612260002_sales_and_purchase_security.sql` after the deposit migration.
- Deploy `supabase/functions/owner-catalog`.
- Purchase RPC writes `store_orders` and atomically debits wallet/consumes inventory.
- Owner Studio sales history reads the ledger; owner authorization requires the Supabase Auth app_metadata claim `vortex_role=owner`.
