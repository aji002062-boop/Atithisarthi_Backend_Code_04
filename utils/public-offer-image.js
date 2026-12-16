"use strict";

// Only the already admitted, active first notice can supply an image. Never
// fetch an arbitrary client URL or sign an object with a service credential.
const variants = new WeakMap();
const limit = 3 * 1024 * 1024;
let inFlight = 0;
function publicAsset(item, slug, origin) {
  if (!item || item.hotelSlug !== slug || !/^[a-z0-9-]{1,120}$/.test(slug)) return null;
  try {
    const url = new URL(item.imageUrl);
    const prefix = "/storage/v1/object/public/hotel-assets/" + slug + "/";
    if (url.origin !== new URL(origin).origin || url.protocol !== "https:" ||
        url.username || url.password || url.hash || url.search ||
        !url.pathname.startsWith(prefix) ||
        !/^[a-zA-Z0-9_./-]+\.(?:png|jpe?g|webp)$/i.test(url.pathname.slice(prefix.length))) return null;
    return url;
  } catch { return null; }
}

async function encode(url, get) {
  const response = await get(url, {redirect:"error", signal:AbortSignal.timeout(2200)});
  if (!response.ok || !/^image\/(png|jpeg|webp)(;|$)/i.test(response.headers.get("content-type") || "") ||
      Number(response.headers.get("content-length")) > limit) {
    await response.body?.cancel();
    return null;
  }
  const chunks = [];
  let total = 0;
  for await (const part of response.body) {
    total += part.length;
    if (total > limit) return null;
    chunks.push(part);
  }
  if (total < 36 * 1024) return null;
  const buffer = Buffer.concat(chunks);
  if (!(buffer.subarray(0,8).equals(Buffer.from("89504e470d0a1a0a","hex")) ||
        buffer.readUInt16BE() === 0xffd8 ||
        (buffer.toString("ascii",0,4) === "RIFF" && buffer.toString("ascii",8,12) === "WEBP"))) return null;
  const image = require("sharp")(buffer, {limitInputPixels:12000000, failOn:"error"});
  const meta = await image.metadata();
  if (meta.pages > 1 || !["jpeg","png","webp"].includes(meta.format)) return null;
  const bytes = await image.rotate().resize({width:480,height:820,fit:"inside",withoutEnlargement:true})
    .webp({quality:82, effort:3}).toBuffer();
  return bytes.length < 56000 && bytes.length * 1.5 < total ? bytes.toString("base64") : null;
}

async function mobileOffer(payload, slug, origin, get = fetch) {
  const first = payload?.notifications?.[0];
  const url = publicAsset(first, slug, origin);
  if (!url) return payload;
  // Lifetime and identity follow the existing 30-second canonical payload cache.
  let entry = variants.get(payload);
  if (!entry || entry.href !== url.href) {
    if (inFlight >= 2) return payload;
    inFlight++;
    const result = encode(url, get).catch(() => null).finally(() => { inFlight--; });
    entry = {href:url.href, result};
    variants.set(payload, entry);
  }
  const webp = await entry.result;
  return webp ? {...payload, firstOfferWebp:webp} : payload;
}
module.exports = {mobileOffer,publicAsset};
