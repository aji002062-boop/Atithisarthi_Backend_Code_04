"use strict";

// Run only after the manual staging-session checkpoint. This is not server.js.
// No dotenv, seed, SQL installer, scheduler, sender or worker is loaded here.
// All settings must already be supplied explicitly in this process environment.
const { createStagingApp, disabledConfig } = require("./staging-app");
const PROJECT = "bshkrtyrykaxaypzntzv";
const EXPECTED_URL = `https://${PROJECT}.supabase.co`;
const enabled = new Set(["TASK8_STAGING_LOCAL_ENABLED", "TENANT_RUNTIME_ENABLED", "AUTH_SESSION_ISSUANCE_ENABLED", "AUTH_REFRESH_ENABLED", "AUTH_RBAC_ENFORCEMENT_ENABLED"]);

function rejected() { throw new Error("TASK8_STAGING_LAUNCH_CONFIG_REJECTED"); }
function readStagingLaunchConfig(source = process.env, args = process.argv.slice(2), execArgs = process.execArgv) {
  if (args.length !== 1 || args[0] !== "--staging-loopback-only" || source.TASK8_STAGING_LOCAL_ENABLED !== "true" ||
    source.NODE_ENV !== "development" || String(source.NODE_OPTIONS || "").trim() ||
    execArgs.some(arg => /^(?:--require|--import|--loader|-r|--eval|-e)(?:=|$)/.test(arg)) || source.SUPABASE_URL !== EXPECTED_URL) rejected();
  const text = source.TASK8_STAGING_LOCAL_PORT || "55460";
  if (!/^[1-9][0-9]{3,4}$/.test(text)) rejected();
  const port = Number(text);
  if (port < 1024 || port > 65535) rejected();
  const origin = `http://127.0.0.1:${port}`;
  for (const key of enabled) if (source[key] !== "true") rejected();
  for (const [key, value] of Object.entries(source)) if (/_ENABLED$/.test(key) && value === "true" && !enabled.has(key)) rejected();
  for (const key of ["AUTH_LEGACY_TOKEN_ACCEPTED", "AUTH_REFRESH_COOKIE_SECURE"]) if (source[key] !== "false") rejected();
  if (!["lax", "strict"].includes(source.AUTH_REFRESH_COOKIE_SAME_SITE) || source.TRUST_PROXY_HOPS !== "0" ||
    ["FRONTEND_URL", "ADMIN_URL", "FRONTEND_ORIGINS"].some(key => source[key] !== origin) ||
    String(source.PUBLIC_TENANT_HOST_ALIASES || "").trim()) rejected();
  for (const key of ["SUPABASE_SERVICE_ROLE_KEY", "JWT_SECRET", "ACCESS_TOKEN_SECRET", "REFRESH_TOKEN_HMAC_SECRET", "TENANT_DATABASE_URL"]) {
    const minimum = ["ACCESS_TOKEN_SECRET", "REFRESH_TOKEN_HMAC_SECRET"].includes(key) ? 32 : 1;
    if (typeof source[key] !== "string" || source[key].length < minimum || /[\r\n]/.test(source[key]) || /REPLACE_WITH_/i.test(source[key])) rejected();
  }
  for (const [key, min, max, fallback] of [["AUTH_ACCESS_TOKEN_TTL_SECONDS", 60, 1200, "900"], ["AUTH_REFRESH_TOKEN_TTL_SECONDS", 300, 691200, "604800"]]) {
    const ttl = source[key] || fallback;
    if (!/^[0-9]+$/.test(ttl) || Number(ttl) < min || Number(ttl) > max) rejected();
  }
  // Validate identity without returning, logging or embedding the credential URL.
  try {
    const url = new URL(source.TENANT_DATABASE_URL), username = decodeURIComponent(url.username);
    const direct = url.hostname === `db.${PROJECT}.supabase.co` && username === "app_tenant_runtime" && (!url.port || url.port === "5432");
    const pooled = /^[a-z0-9-]+\.pooler\.supabase\.com$/.test(url.hostname) && username === `app_tenant_runtime.${PROJECT}` && ["5432", "6543"].includes(url.port);
    if (url.protocol !== "postgresql:" || !(direct || pooled) || !url.password || url.pathname !== "/postgres" || url.hash ||
      [...url.searchParams].length !== 1 || url.searchParams.get("sslmode") !== "verify-full") rejected();
  } catch { rejected(); }
  return Object.freeze({ port, host: "127.0.0.1", origin, projectReference: PROJECT, task8RuntimeEnabled: false });
}

function startStagingLoopback() {
  // Guard before importing authentication, env, Supabase or database modules.
  const config = readStagingLaunchConfig();
  const logger = require("../utils/logger");
  logger.installSafeConsole();
  require("../utils/auth-session").assertSessionConfig();
  const authRouter = require("../routes/auth");
  const { createSaasRouter } = require("./router");
  const app = createStagingApp({ port: config.port, authRouter, saasRouter: createSaasRouter({ config: disabledConfig }) });
  const server = app.listen(config.port, config.host, () => {
    // Fixed public address only. No environment, credential or identity dump.
    process.stdout.write(`Task 8 staging session check: ${config.origin}/staging\nTask 8 controls remain OFF.\n`);
  });
  let stopping = false;
  const stop = () => {
    if (stopping) return;
    stopping = true;
    server.close(async () => {
      await require("../utils/tenant-database").closeTenantPool().catch(() => undefined);
    });
    server.closeIdleConnections?.();
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  server.once("error", () => { process.stderr.write("TASK8_STAGING_LISTENER_FAILED\n"); process.exitCode = 1; stop(); });
  return server;
}

if (require.main === module) {
  try { startStagingLoopback(); }
  catch { process.stderr.write("TASK8_STAGING_LAUNCH_CONFIG_REJECTED\n"); process.exitCode = 1; }
}
module.exports = { readStagingLaunchConfig, startStagingLoopback };
