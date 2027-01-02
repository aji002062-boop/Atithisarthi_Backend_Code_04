"use strict";

// Integration tests create databases and roles on a disposable loopback cluster.
// Windows can reserve the default port. Never inherit an application DB host or URL.
module.exports = function localPostgres() {
  const port = Number(process.env.CASHIER_PG_PORT ?? 57419);
  if (!Number.isInteger(port) || port < 1024 || port > 65535 || !process.env.CASHIER_PG_PASSWORD) {
    throw new Error("Expected a disposable local PostgreSQL test port and password");
  }
  return {
    host: "127.0.0.1", port, user: "postgres", database: "postgres",
    password: process.env.CASHIER_PG_PASSWORD, ssl: false
  };
};
