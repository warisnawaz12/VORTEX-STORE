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

## Configure the secure Owner account
1. Create the owner's account through the normal VORTEX STORE sign-up flow so it exists in Supabase Auth.
2. In Supabase SQL Editor, replace `OWNER_EMAIL_HERE` with that exact email and run this once:
   ```sql
   update auth.users
   set raw_app_meta_data = coalesce(raw_app_meta_data, '{}'::jsonb)
     || '{"vortex_role":"owner"}'::jsonb
   where email = 'OWNER_EMAIL_HERE';
   ```
3. Sign out and sign back in to refresh the JWT. The account should then be recognized as Owner by the server.
4. Never put the service-role key in website code, GitHub, or chat. Keep it only in Supabase-managed Edge Function secrets.

The Owner Studio's legacy passcode is only a visual gate; server-side catalog edits, reseller approvals, and the all-sales ledger require this Supabase Auth owner claim.

Purchase requests also carry a per-selection idempotency UUID, so a network retry returns the already-created order instead of consuming a second key.
