"use strict";

const gzip = require("node:util").promisify(require("node:zlib").gzip);

async function sendOrderList(req, res, payload) {
  res.vary("Accept-Encoding");
  if (!req.headers["accept-encoding"] || req.acceptsEncodings("gzip","identity") !== "gzip") {
    return res.json(payload);
  }
  const bytes = Buffer.from(JSON.stringify(payload));
  if (bytes.length < 4096) return res.json(payload);
  const compressed = await gzip(bytes,{level:2});
  if (compressed.length >= bytes.length) return res.json(payload);
  res.set("Content-Type","application/json; charset=utf-8");
  res.set("Content-Encoding","gzip");
  return res.send(compressed);
}

module.exports = {sendOrderList};
