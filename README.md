# ServeHotels backend

This repository is the source for the existing Railway service in outstanding-victory. The production environment is used for controlled development. Push reviewed changes to main. Railway builds this repository at its root, installs the locked Node dependencies and runs npm start. A GitHub deployment exposes its commit SHA at /api/health. Confirm that it matches git rev-parse origin/main, check /api/readiness and test authenticated access before declaring a deployment verified. If a webhook is delayed, inspect deployment history before selecting the latest main revision from the configured source.

Keep the frontend in [the separate Cloudflare repository](https://github.com/narayanpatilharda08-web/Atithisarthi_Frontend_Code). For the routing integration test, place the two checkouts in adjacent backend and frontend folders. Run the following commands from this checkout.

    npm ci
    node --test tests/task8-continuity.test.js tests/task8-saas.test.js tests/connected-owner.test.js tests/tenant-mutation-client.test.js tests/saas/public-routing-isolation.test.cjs

Store credentials only in private service settings. Never deploy the loopback owner flags. Production activation and provider billing remain disabled.

## Database migrations

The migration [staff_plan_access](supabase/migrations/20261215071506_staff_plan_access.sql) was applied to the shared development database under hosted version 20261215075003. The source timestamp differs. Check the migration name and installed definitions before considering any changes. A push does not execute database migrations. Never replay the full schema on the shared project.

The [guarded recovery script](scripts/saas/recovery/restore-staff-plan-access.sql) is a separate operator action. Review it against the actual installed version, pause dependent traffic and use a single authorized migration transaction if recovery is needed. Keep RLS, session checks and grant boundaries intact.
