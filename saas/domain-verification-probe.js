"use strict";

// Explicit, read-only observation adapter. No environment, credentials, database,
// resolver, socket, timer or request is created by importing this module.
const { Resolver } = require("node:dns/promises");
const https = require("node:https");
const tls = require("node:tls");
const { isIP } = require("node:net");
const { createHash, timingSafeEqual } = require("node:crypto");

const PREFIX = "TASK8_DOMAIN_PROBE_";
const DEADLINE_MS = 12000;
// The release inventory grows with each deployed asset. Keep the reference
// response and every pinned IPv4/IPv6 response under the same byte budget.
const MANIFEST_BYTE_LIMIT = 128 * 1024;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DIGEST = /^[a-f0-9]{64}$/;
const JOB_KEYS = ["domainId", "tenantId", "propertyId", "hostname", "challengeDigest", "revision", "expiresAt"];
const SPECIAL_NAMES = ["alt", "arpa", "example", "example.com", "example.net", "example.org", "internal", "invalid", "local", "localhost", "onion", "test"];
const INTERNAL = new WeakMap();
const codeError = suffix => {
  const code = PREFIX + suffix, error = Object.assign(new Error(code), { code });
  INTERNAL.set(error, code); return error;
};
const internalCode = error => (typeof error === "object" && error !== null) || typeof error === "function" ? INTERNAL.get(error) : undefined;
const externalDnsCode = error => { try { const code = error?.code; return typeof code === "string" ? code : undefined; } catch { return undefined; } };
const requireValue = (condition, suffix) => { if (!condition) throw codeError(suffix); };
const sha = value => createHash("sha256").update(value).digest("hex");

function strictHostname(hostname) {
  return typeof hostname === "string" && hostname.length <= 253 && hostname.length >= 4
    && /^[a-z0-9.-]+$/.test(hostname) && hostname.includes(".") && !isIP(hostname)
    && hostname.split(".").every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))
    && /[a-z]/.test(hostname.split(".").at(-1))
    && !SPECIAL_NAMES.some(suffix => hostname === suffix || hostname.endsWith("." + suffix));
}

function addressValue(address) {
  if (typeof address !== "string" || address.includes("%")) return null;
  const family = isIP(address);
  if (family === 4) return { family, value: address.split(".").reduce((value, part) => (value << 8n) | BigInt(part), 0n) };
  if (family !== 6) return null;
  let text = address.toLowerCase();
  if (text.includes(".")) {
    const separator = text.lastIndexOf(":");
    const ipv4 = addressValue(text.slice(separator + 1));
    if (ipv4?.family !== 4) return null;
    text = text.slice(0, separator + 1) + (ipv4.value >> 16n).toString(16) + ":" + (ipv4.value & 65535n).toString(16);
  }
  const halves = text.split("::");
  const left = halves[0] ? halves[0].split(":") : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const words = halves.length === 2 ? [...left, ...Array(8 - left.length - right.length).fill("0"), ...right] : left;
  if (words.length !== 8) return null;
  return { family, value: words.reduce((value, word) => (value << 16n) | BigInt("0x" + word), 0n) };
}

function range(cidr) {
  const [address, length] = cidr.split("/");
  const parsed = addressValue(address);
  const shift = BigInt((parsed.family === 4 ? 32 : 128) - Number(length));
  return { family: parsed.family, prefix: parsed.value >> shift, shift };
}
// Conservative union of IANA special-purpose ranges, reviewed 2026-11-16.
// Even globally reachable special-purpose exceptions are excluded. Multicast and
// reserved space are also excluded. IPv6 must first belong to global 2000::/3.
const IPV4_DENY = ["0.0.0.0/8", "10.0.0.0/8", "100.64.0.0/10", "127.0.0.0/8", "169.254.0.0/16", "172.16.0.0/12",
  "192.0.0.0/24", "192.0.2.0/24", "192.31.196.0/24", "192.52.193.0/24", "192.88.99.0/24", "192.168.0.0/16",
  "192.175.48.0/24", "198.18.0.0/15", "198.51.100.0/24", "203.0.113.0/24", "224.0.0.0/4", "240.0.0.0/4"].map(range);
const IPV6_ALLOW = range("2000::/3");
const IPV6_DENY = ["2001::/23", "2001:db8::/32", "2002::/16", "2620:4f:8000::/48", "3fff::/20"].map(range);
const contains = (parsed, block) => parsed.family === block.family && (parsed.value >> block.shift) === block.prefix;
function isPublicAddress(address) {
  const parsed = addressValue(address);
  return !!parsed && (parsed.family === 4 ? !IPV4_DENY.some(block => contains(parsed, block))
    : contains(parsed, IPV6_ALLOW) && !IPV6_DENY.some(block => contains(parsed, block)));
}
function addressKey(address) {
  const parsed = addressValue(address);
  return parsed ? `${parsed.family}:${parsed.value.toString(16)}` : "";
}

function validateJob(input, now) {
  requireValue(input && typeof input === "object" && !Array.isArray(input)
    && Object.keys(input).sort().join(",") === [...JOB_KEYS].sort().join(","), "JOB_INVALID");
  requireValue(typeof input.domainId === "string" && UUID.test(input.domainId)
    && typeof input.tenantId === "string" && UUID.test(input.tenantId)
    && typeof input.propertyId === "string" && /^[1-9][0-9]{0,18}$/.test(input.propertyId)
    && BigInt(input.propertyId) <= 9223372036854775807n
    && strictHostname(input.hostname) && ("_saas-verify." + input.hostname).length <= 253
    && typeof input.challengeDigest === "string" && DIGEST.test(input.challengeDigest)
    && Number.isSafeInteger(input.revision) && input.revision > 0
    && typeof input.expiresAt === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(input.expiresAt), "JOB_INVALID");
  const expires = Date.parse(input.expiresAt);
  requireValue(Number.isFinite(expires)
    && new Date(expires).toISOString().replace(".000Z", "Z") === input.expiresAt.replace(".000Z", "Z"), "JOB_INVALID");
  requireValue(expires > now, "JOB_EXPIRED");
  // Snapshot trusted database job metadata; caller mutations cannot retarget I/O.
  return Object.freeze({ ...input });
}

function createDomainVerificationProbe(options) { return makeProbe(options, false); }
// Selected only by the server for platform claims. No browser/job field can
// switch a delegated or custom hostname from TXT to platform verification.
function createPlatformProbe(options) { return makeProbe(options, true); }
function makeProbe({ enabled = false, expectedIngress, expectedManifestSha256,
  authorizeJob, resolverFactory = options => new Resolver(options), request = https.request, clock = Date.now } = {}, platform) {
  requireValue(enabled === true, "DISABLED");
  requireValue(strictHostname(expectedIngress) && typeof expectedManifestSha256 === "string" && DIGEST.test(expectedManifestSha256)
    && typeof authorizeJob === "function" && typeof resolverFactory === "function"
    && typeof request === "function" && typeof clock === "function", "CONFIG_INVALID");
  return Object.freeze({
    async probe(input) {
      let started, job;
      try { started = clock(); requireValue(Number.isSafeInteger(started) && started >= 0, "CLOCK_INVALID"); }
      catch (error) { throw internalCode(error) ? error : codeError("CLOCK_INVALID"); }
      try { job = validateJob(input, started); }
      catch (error) { throw internalCode(error) ? error : codeError("JOB_INVALID"); }
      const scope = { domainId: job.domainId, tenantId: job.tenantId, propertyId: job.propertyId,
        revision: job.revision, hostname: job.hostname };
      const flags = { ownershipVerified: false, publicAddressesVerified: false, ingressVerified: false,
        tlsReady: false, frontendBuildVerified: false, propertyRoutingVerified: false };
      const requests = new Set(), sockets = new Set();
      const validTls = new Set();
      let resolver, timer, stopped = false, validUntil = Math.min(started + 300000, Date.parse(job.expiresAt));
      let chosen = [], certificateDigests = [];
      const currentTime = () => {
        const now = clock();
        requireValue(Number.isSafeInteger(now) && now >= started, "CLOCK_INVALID");
        return now;
      };
      const active = () => {
        requireValue(!stopped && currentTime() - started < DEADLINE_MS, "DEADLINE");
        requireValue(currentTime() < Date.parse(job.expiresAt), "JOB_EXPIRED");
      };
      const cleanup = () => {
        if (stopped) return;
        stopped = true;
        clearTimeout(timer);
        try { resolver?.cancel(); } catch { /* cleanup never exposes resolver messages */ }
        for (const req of requests) { try { req.destroy(); } catch { /* best effort close */ } }
        for (const socket of sockets) { try { socket.destroy(); } catch { /* best effort close */ } }
      };
      const resolve = async (method, hostname, options, missing = false) => {
        active();
        try {
          const result = await resolver[method](hostname, options);
          active();
          requireValue(Array.isArray(result), "DNS_RESPONSE_INVALID");
          return result;
        } catch (error) {
          active();
          if (internalCode(error)) throw error;
          if (missing && ["ENODATA", "ENOTFOUND"].includes(externalDnsCode(error))) return [];
          throw codeError("DNS_UNAVAILABLE");
        }
      };
      const addresses = async hostname => {
        const [ipv4, ipv6] = await Promise.all([resolve("resolve4", hostname, { ttl: true }, true), resolve("resolve6", hostname, { ttl: true }, true)]);
        requireValue(ipv4.length + ipv6.length > 0, "ADDRESS_MISSING");
        requireValue(ipv4.length + ipv6.length <= 8, "ADDRESS_LIMIT");
        const records = [...ipv4.map(record => ({ record, family: 4 })), ...ipv6.map(record => ({ record, family: 6 }))];
        requireValue(records.every(({ record, family }) => record && typeof record === "object" && typeof record.address === "string"
          && isIP(record.address) === family && Number.isSafeInteger(record.ttl) && record.ttl >= 0), "DNS_RESPONSE_INVALID");
        requireValue(records.every(({ record }) => isPublicAddress(record.address)), "ADDRESS_UNSAFE");
        return [...new Map(records.map(({ record, family }) => [addressKey(record.address), { address: record.address, family }])).values()];
      };

      const manifest = address => new Promise((resolveManifest, rejectManifest) => {
        let settled = false, req, peer, tlsChecked = false, bytes = 0;
        const hash = createHash("sha256");
        const finish = error => {
          if (settled) return;
          settled = true;
          if (error) rejectManifest(error); else resolveManifest();
          try { req?.destroy(); } catch { /* always close this one-use connection */ }
        };
        const verifySocket = socket => {
          active();
          requireValue(socket && socket.authorized === true && !socket.authorizationError, "TLS_UNVERIFIED");
          requireValue(isPublicAddress(socket.remoteAddress) && addressKey(socket.remoteAddress) === addressKey(address.address)
            && socket.remotePort === 443, "REMOTE_ADDRESS_MISMATCH");
          requireValue(["TLSv1.2", "TLSv1.3"].includes(socket.getProtocol()), "TLS_PROTOCOL_INVALID");
          const cert = socket.getPeerCertificate();
          requireValue(cert && typeof cert.subjectaltname === "string" && cert.subjectaltname.length > 0
            && !tls.checkServerIdentity(job.hostname, cert), "TLS_HOSTNAME_MISMATCH");
          if (platform) {
            const names = cert.subjectaltname.toLowerCase().split(/,\s*/);
            requireValue(names.includes("dns:*.servehotels.xyz") && names.includes("dns:servehotels.xyz")
              && !tls.checkServerIdentity(expectedIngress, cert), "TLS_HOSTNAME_MISMATCH");
          }
          const notBefore = Date.parse(cert.valid_from), notAfter = Date.parse(cert.valid_to), now = currentTime();
          requireValue(Number.isFinite(notBefore) && Number.isFinite(notAfter) && notBefore <= now && now < notAfter, "TLS_CERTIFICATE_EXPIRED");
          validUntil = Math.min(validUntil, notAfter);
          certificateDigests.push(Buffer.isBuffer(cert.raw) ? sha(cert.raw) : sha(JSON.stringify({ notBefore, notAfter, san: cert.subjectaltname || "" })));
          validTls.add(addressKey(address.address));
          flags.tlsReady = validTls.size === chosen.length;
          tlsChecked = true;
        };
        const response = res => {
          try {
            active();
            requireValue(tlsChecked && res.socket === peer, "TLS_UNVERIFIED");
            verifySocket(res.socket);
            requireValue(res.statusCode === 200, "HTTP_STATUS_INVALID");
            const encoding = res.headers?.["content-encoding"];
            requireValue(encoding === undefined || encoding === "identity", "HTTP_ENCODING_INVALID");
            const length = res.headers?.["content-length"];
            requireValue(length === undefined || (typeof length === "string" && /^(0|[1-9][0-9]*)$/.test(length) && Number(length) <= MANIFEST_BYTE_LIMIT), "BODY_LIMIT");
          } catch (error) { finish(error); res.destroy(); return; }
          res.on("data", chunk => {
            if (settled) return;
            try {
              active();
              const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
              bytes += data.length;
              requireValue(bytes <= MANIFEST_BYTE_LIMIT, "BODY_LIMIT");
              hash.update(data);
            } catch (error) { finish(error); res.destroy(); }
          });
          res.once("end", () => {
            if (settled) return;
            try {
              active();
              requireValue(res.complete === true, "HTTP_RESPONSE_INCOMPLETE");
              requireValue(hash.digest("hex") === expectedManifestSha256, "MANIFEST_MISMATCH");
              finish();
            } catch (error) { finish(error); }
          });
          res.once("error", () => finish(codeError("HTTP_UNAVAILABLE")));
          res.once("aborted", () => finish(codeError("HTTP_RESPONSE_INCOMPLETE")));
        };
        try {
          active();
          req = request({ protocol: "https:", hostname: address.address, family: address.family, port: 443,
            servername: job.hostname, method: "GET", path: "/_release-manifest.json", agent: false, maxHeaderSize: 8192,
            rejectUnauthorized: true, minVersion: "TLSv1.2", checkServerIdentity: (_hostname, cert) => tls.checkServerIdentity(job.hostname, cert),
            headers: { Host: job.hostname, Accept: "application/json", "Accept-Encoding": "identity", Connection: "close" } }, response);
          requireValue(req && typeof req.on === "function" && typeof req.once === "function"
            && typeof req.end === "function" && typeof req.destroy === "function", "TRANSPORT_INVALID");
          requests.add(req);
          req.once("socket", socket => {
            if (stopped || settled) { try { socket.destroy(); } catch { /* late assignment after cancellation */ } return; }
            peer = socket;
            sockets.add(socket);
            socket.once("secureConnect", () => {
              try { verifySocket(socket); } catch (error) { finish(error); }
            });
          });
          req.once("error", () => finish(codeError("HTTP_UNAVAILABLE")));
          req.end();
        } catch (error) { finish(error); }
      });

      const checkTxt = async () => {
        const records = await resolve("resolveTxt", "_saas-verify." + job.hostname);
        requireValue(records.length <= 32, "TXT_LIMIT");
        let total = 0, matched = false;
        for (const chunks of records) {
          requireValue(Array.isArray(chunks) && chunks.length > 0 && chunks.length <= 8
            && chunks.every(chunk => typeof chunk === "string" && Buffer.byteLength(chunk) <= 255), "TXT_LIMIT");
          const value = chunks.join("");
          total += Buffer.byteLength(value);
          requireValue(total <= 8192 && Buffer.byteLength(value) <= 2048, "TXT_LIMIT");
          if (timingSafeEqual(Buffer.from(sha(value), "hex"), Buffer.from(job.challengeDigest, "hex"))) matched = true;
        }
        requireValue(matched, "OWNERSHIP_UNVERIFIED");
        flags.ownershipVerified = true;
      };
      const run = async () => {
        requireValue(await authorizeJob(job) === true, "UNAUTHORIZED");
        if (platform) requireValue(expectedIngress === "www.servehotels.xyz" &&
          require("./platform-name").platformName(job.hostname), "UNAUTHORIZED");
        active();
        resolver = resolverFactory({ timeout: 1500, tries: 1 });
        requireValue(resolver && ["resolveTxt", "resolveCname", "resolve4", "resolve6", "cancel"].every(method => typeof resolver[method] === "function"), "RESOLVER_INVALID");
        if (platform) {
          requireValue(!(await resolve("resolveNs",job.hostname,undefined,true)).length,"INGRESS_UNVERIFIED");
        } else await checkTxt();
        let name = job.hostname, hops = 0, flattened = false;
        const visited = new Set([name]);
        while (name !== expectedIngress) {
          requireValue(hops < 4, "CNAME_LIMIT");
          const answers = await resolve("resolveCname", name, undefined, true);
          if (platform) requireValue(answers.length === 0,"INGRESS_UNVERIFIED");
          // Cloudflare flattens proxied records. Only our own direct subdomains
          // may substitute identical ingress sets for a visible CNAME chain.
          if (!answers.length && !hops && expectedIngress==="www.servehotels.xyz" &&
              /^[a-z0-9-]+\.servehotels\.xyz$/.test(name)) {
            flattened=true;
            break;
          }
          requireValue(answers.length === 1 && typeof answers[0] === "string", "INGRESS_UNVERIFIED");
          const next = answers[0].toLowerCase().replace(/\.$/, "");
          requireValue(strictHostname(next), "CNAME_UNSAFE");
          requireValue(!visited.has(next), "CNAME_LOOP");
          visited.add(next); name = next; hops++;
        }
        const [hostAddresses, ingressAddresses] = await Promise.all([addresses(job.hostname), addresses(expectedIngress)]);
        flags.publicAddressesVerified = true;
        const approved = new Set(ingressAddresses.map(address => addressKey(address.address)));
        if (flattened) requireValue(hostAddresses.length===approved.size,"INGRESS_ADDRESS_MISMATCH");
        // Require all host answers to be approved, not just one lucky CDN overlap.
        requireValue(hostAddresses.every(address => approved.has(addressKey(address.address))), "INGRESS_ADDRESS_MISMATCH");
        chosen = hostAddresses;
        flags.ingressVerified = true;
        for (const address of chosen) { active(); await manifest(address); }
        active();
        flags.frontendBuildVerified = true;
        if (platform) flags.ownershipVerified = true;
        return PREFIX + "OBSERVED";
      };

      let reasonCode;
      try {
        reasonCode = await Promise.race([run(), new Promise((_, reject) => {
          timer = setTimeout(() => { cleanup(); reject(codeError("DEADLINE")); }, DEADLINE_MS);
        })]);
      } catch (error) {
        reasonCode = internalCode(error) || PREFIX + "UNAVAILABLE";
      } finally { cleanup(); }
      const observation = { ...scope, ...flags, reasonCode, observedAt: new Date(started).toISOString(),
        validUntil: new Date(validUntil).toISOString(), publicActivationApproved: false };
      const evidenceDigest = sha(JSON.stringify({ observation, challengeDigest: job.challengeDigest,
        expectedIngress, expectedManifestSha256, addressDigests: chosen.map(address => sha(addressKey(address.address))).sort(),
        certificateDigests: [...new Set(certificateDigests)].sort() }));
      return Object.freeze({ ...observation, evidenceDigest });
    }
  });
}

module.exports = { createDomainVerificationProbe, createPlatformProbe, isPublicAddress, strictHostname, MANIFEST_BYTE_LIMIT };
