"use strict";

const gzip = require("node:util").promisify(require("node:zlib").gzip);

// Only for completed staff read models, after permission filtering. Never
// compress login credentials, event streams or mixed error responses.
async function sendStaffList(req, res, payload) {
  res.vary("Accept-Encoding");
  if (!req.headers["accept-encoding"] || req.acceptsEncodings("gzip","identity") !== "gzip") {
    return res.json(payload);
  }
  const bytes = Buffer.from(JSON.stringify(payload));
  if (bytes.length < 1400) return res.json(payload);
  const compressed = await gzip(bytes,{level:2});
  if (compressed.length >= bytes.length) return res.json(payload);
  res.set("Content-Type","application/json; charset=utf-8");
  res.set("Content-Encoding","gzip");
  return res.send(compressed);
}

module.exports = {sendOrderList:sendStaffList,sendStaffList};
