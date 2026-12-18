# ServeHotels backend

This repository is the source for the existing Railway service in outstanding-victory. The production environment is used for controlled development. Push reviewed changes to main. Railway builds this repository at its root, installs the locked Node dependencies and runs npm start. A GitHub deployment exposes its commit SHA at /api/health. Confirm that it matches git rev-parse origin/main, check /api/readiness and test authenticated access before declaring a deployment verified. If a webhook is delayed, inspect deployment history before selecting the latest main revision from the configured source.

Keep the frontend in [the separate Cloudflare repository](https://github.com/narayanpatilharda08-web/Atithisarthi_Frontend_Code). For the routing integration test, place the two checkouts in adjacent backend and frontend folders. Run the following commands from this checkout.

    npm ci
    node --test tests/task8-continuity.test.js tests/task8-saas.test.js tests/connected-owner.test.js tests/tenant-mutation-client.test.js tests/saas/public-routing-isolation.test.cjs

Store credentials only in private service settings. Never deploy the loopback owner flags. Production activation and provider billing remain disabled.

## Owner self-service

The Permissions screen in the SaaS workspace controls profile, hours, restaurant, hotel, website, billing and advance policy per property. New sections require a grant. Existing billing and advance access is inherited. The staff dashboard exposes Business settings and Account security under the owner profile. Managed property sessions and current plan features are checked on the server. Publication stays separately locked.

For a forgotten PIN, independently verify the owner using original onboarding records, select the approved business in Permissions, choose Recover owner PIN and reauthenticate. Give the single-use code directly to the verified owner over a protected channel. The code expires after 10 minutes. The owner chooses a new 6–12 digit PIN via Forgot owner PIN. No mail, SMS or WhatsApp provider is used. Issuing a code ends existing sessions and replaces the previous code. The existing PIN is replaced on successful redemption. Changing the PIN also cancels outstanding codes. Use a fresh code if the response is lost. Never use newly edited contact information as identity evidence.

## Database migrations

[Owner settings and security](supabase/migrations/20261218065250_owner_settings_security.sql) was installed as hosted version 20261218070135. The existing profile JSON fields, auth tables, role grants and session invalidation trigger remain authoritative. No plaintext recovery value is stored. Check the migration name before applying changes.

For recovery, pause writes and revert the frontend and backend together to their last compatible versions. Keep the additive migration installed. The six previous limits remain compatible and the private recovery columns can expire unused. Revoke pending codes by clearing only recovery_digest, recovery_until and recovery_owner on the affected lifecycle row in a scoped operator transaction. Keep audit and revocation history. Do not restore prior credential hashes or sessions. Reapply the compatible services and confirm access, private status and tenant boundaries before resuming writes.


The migration [staff_plan_access](supabase/migrations/20261215071506_staff_plan_access.sql) was applied to the shared development database under hosted version 20261215075003. The source timestamp differs. Check the migration name and installed definitions before considering any changes. A push does not execute database migrations. Never replay the full schema on the shared project.

The [guarded recovery script](scripts/saas/recovery/restore-staff-plan-access.sql) is a separate operator action. Review it against the actual installed version, pause dependent traffic and use a single authorized migration transaction if recovery is needed. Keep RLS, session checks and grant boundaries intact.
