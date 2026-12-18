# ServeHotels backend

This repository is the source for the existing Railway service in outstanding-victory. The production environment is used for controlled development. Push reviewed changes to main. Railway builds this repository at its root, installs the locked Node dependencies and runs npm start. A GitHub deployment exposes its commit SHA at /api/health. Confirm that it matches git rev-parse origin/main, check /api/readiness and test authenticated access before declaring a deployment verified. If a webhook is delayed, inspect deployment history before selecting the latest main revision from the configured source.

Keep the frontend in [the separate Cloudflare repository](https://github.com/narayanpatilharda08-web/Atithisarthi_Frontend_Code). For the routing integration test, place the two checkouts in adjacent backend and frontend folders. Run the following commands from this checkout.

    npm ci
    node --test tests/task8-continuity.test.js tests/task8-saas.test.js tests/connected-owner.test.js tests/tenant-mutation-client.test.js tests/saas/public-routing-isolation.test.cjs

Store credentials only in private service settings. Never deploy the loopback owner flags. Production activation and provider billing remain disabled.

## Owner self-service

The Permissions screen in the SaaS workspace controls profile, hours, restaurant, hotel, website, billing and advance policy per property. New sections require a grant. Existing billing and advance access is inherited. The staff dashboard exposes Business settings and Account security under the owner profile. Managed property sessions and current plan features are checked on the server. Publication stays separately locked.

For a forgotten PIN, independently verify the owner using original onboarding records, select the approved business in Permissions, choose Recover owner PIN and reauthenticate. Give the single-use code directly to the verified owner over a protected channel. The code expires after 10 minutes. The owner chooses a new 6–12 digit PIN via Forgot owner PIN. No mail, SMS or WhatsApp provider is used. Issuing a code ends existing sessions and replaces the previous code. Issuing a code blocks the old PIN from obtaining usable access until successful redemption. An expired code leaves the owner locked until a replacement is redeemed. Changing the PIN also cancels outstanding codes. Use a fresh code if the response is lost. Never use newly edited contact information as identity evidence.

## Database migrations

[Owner settings and security](supabase/migrations/20261218065250_owner_settings_security.sql) was installed as hosted version 20261218070135. The existing profile JSON fields, auth tables, role grants and session invalidation trigger remain authoritative. No plaintext recovery value is stored. Check the migration name before applying changes.

For recovery, pause writes and revert the frontend and backend together to their last compatible versions. Keep the additive migration installed. The six previous limits remain compatible. Supersede pending codes with a freshly verified recovery request. Preserve the owner access lock through recovery. Keep audit and revocation history. Do not restore prior credential hashes or sessions. Reapply the compatible services and confirm access, private status and tenant boundaries before resuming writes.


The migration [staff_plan_access](supabase/migrations/20261215071506_staff_plan_access.sql) was applied to the shared development database under hosted version 20261215075003. The source timestamp differs. Check the migration name and installed definitions before considering any changes. A push does not execute database migrations. Never replay the full schema on the shared project.

The [guarded recovery script](scripts/saas/recovery/restore-staff-plan-access.sql) is a separate operator action. Review it against the actual installed version, pause dependent traffic and use a single authorized migration transaction if recovery is needed. Keep RLS, session checks and grant boundaries intact.

## Staff-only private clients

The [private client migration](supabase/migrations/20261218093000_private_client.sql) was installed under hosted version 20261218074200. It preserves the existing subscription window, lifecycle and administrator password checks. A separate timestamp records private client approval across suspension. No public or payment switch is changed.

1. Create the owner identity during onboarding. An administrator cannot set a sign-in PIN. The backend hashes an unguessable nonnumeric placeholder that cannot be used as a PIN. After private test approval, independently verify identity, then choose **Set up owner PIN** in **Private operations**. Use the same single-use recovery procedure as above.
2. The owner configures the property. Check the invoice identity, applicable taxes, plan, staff and recovery arrangements. Keep a dedicated clean property for client admission. Run simulations on separate fictional data.
3. In **Private operations**, save the required features first. Select **Review private client access**, type the exact slug, confirm the checks, explain the decision and reauthenticate. This requires an eligible private trial or complimentary plan, the verified owner, offline payment configuration, disabled guest channels, completed readiness and an unused operational history. Room operations require configured room tax settings. Admission signs out current staff.
4. A client cannot return to a draft or use the simulated billing, simulated domain verification or publication paths. Suspend access through lifecycle review and retain all records. Resume only after reviewing eligibility. A private client remains subject to its subscription expiry. For application rollback retain the migration, preserve suspensions and credential changes and use a compatible build that supports owner setup. Never revert to administrator-chosen PINs.

## Recovery procedure

Use a trusted Windows operator account with Python 3, PostgreSQL 17 tools and the project's protected connection profile. The [backup command](scripts/saas/private-backup.ps1) needs a read-capable PostgreSQL login in the Windows dialog. It reads the eight application and migration schemas and the existing hotel-assets bucket. Pause business writes while making an operator snapshot. The database dump and storage inventory are separate operations. A changed inventory or any restore hash difference requires a fresh capture. No hosted restore is performed by these commands.

From the backend root run `powershell.exe -NoProfile -File .\scripts\saas\private-backup.ps1` and then `python .\scripts\saas\private-dr.py restore <protected-file-name>`. Keep both the backup and its Windows recovery context protected. Never put keys or records in source control. The connection dialog did not authenticate during the 18 December drill. That drill used the connected Supabase SQL export and separate authenticated object downloads.

To rerun that drill on the original Windows account run `python .\scripts\saas\private-dr.py restore amber-1812 --roundtrip`. The two protected inputs are `rows.dpapi` and `assets.dpapi` in the ServeHotels recovery folder under LocalAppData. The utility initializes a disposable loopback-only cluster, uses non-login role placeholders, checks the source row counts and sorted SHA-256 digests, verifies restored files, and stops and removes its temporary cluster. The optional second database tests PostgreSQL's native archive tools.

This is a data recovery drill. It does not recreate provider-managed infrastructure, login secrets, exact role ownership, grants, sequence ownership or storage service policies. Never attach the application directly to the drill cluster. For incident recovery keep traffic paused, provision the approved database baseline, reinstate the reviewed least-privilege owners, grants, identity sequences and RLS, import the verified records and restore object bytes under their original bucket keys. Invalidate sessions and pending authorizations, verify tenant access and prior issued invoices, and confirm private activation locks before resuming service. A portable, independently retained recovery copy and scheduled backups need separate verification.
