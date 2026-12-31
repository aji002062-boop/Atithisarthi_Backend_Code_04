"use strict";

const { z } = require("zod");
const id = z.string().regex(/^[1-9][0-9]{0,18}$/).refine(v => BigInt(v) <= 9223372036854775807n);
const uuid = z.string().uuid();
const key = z.string().min(8).max(120).regex(/^[a-zA-Z0-9._:-]+$/);
const reason = z.string().trim().min(8).max(500);
const word = z.string().trim().min(1).max(160);
const revision = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const tenant = z.object({ tenantId: uuid }).strict();
const sectionIds = ["about","menu","rooms","reservation","events","gallery","testimonials","contact"];
const colorIds = ["primary","primaryLight","primaryDark","background","backgroundAlt","text","textMuted"];
const copy = z.string().trim().max(160).regex(/^[^<>\u0000-\u001f\u007f]*$/);
const label = max => z.string().trim().max(max).regex(/^[^<>\u0000-\u001f\u007f]*$/);
const hex = z.string().regex(/^#[0-9a-f]{6}$/i);
const radius = z.string().regex(/^\d{1,2}px$/);
const appearance = z.object({
  "typography.preset":z.enum(["default","system"]),
  "layout.containerPreset":z.enum(["default","compact","wide"]),
  "buttons.preset":z.enum(["default","solid","crisp"]),
  "radius.base":radius,
  "radius.small":radius,
  "loadingScreen.logoPrimaryText":label(40),
  "loadingScreen.logoSecondaryText":label(80),
  "loadingScreen.tagline":label(160),
  "loadingScreen.backgroundColor":hex,
  "loadingScreen.accentColor":hex,
  "loadingScreen.textColor":hex,
  "aiAssistant.enabled":z.boolean(),
  "aiAssistant.title":label(160),
  "aiAssistant.intro":label(320),
  "aiAssistant.tone":z.enum(["default","friendly","formal"]),
  "aiAssistant.examplePrompt":label(160),
  "content.navLabels.about":label(80),
  "content.navLabels.menu":label(80),
  "content.navLabels.rooms":label(80),
  "content.navLabels.gallery":label(80),
  "content.navLabels.events":label(80),
  "content.navLabels.testimonials":label(80),
  "content.navLabels.contact":label(80),
  "content.navLabels.reservation":label(80),
  "content.menuCategories.starters":label(80),
  "content.menuCategories.mains":label(80),
  "content.menuCategories.desserts":label(80),
  "content.menuCategories.drinks":label(80),
  "content.menuSection.eyebrow":label(320),
  "content.menuSection.title":label(320),
  "content.menuSection.subtitle":label(320),
  "content.menuSection.fullEyebrow":label(320),
  "content.menuSection.fullTitle":label(320),
  "content.menuSection.fullSubtitle":label(320),
  "content.menuSection.viewFullMenu":label(320),
  "content.ctaLabels.heroPrimary":label(160),
  "content.ctaLabels.heroReservation":label(160),
  "content.ctaLabels.aboutReservation":label(160),
  "content.ctaLabels.cartButton":label(160),
  "content.ctaLabels.menuScrollHint":label(160),
  "content.ctaLabels.loadMore":label(160),
  "content.ctaLabels.loadMoreHint":label(160),
  "content.footerLabels.exploreHeading":label(160),
  "content.footerLabels.about":label(160),
  "content.footerLabels.menu":label(160),
  "content.footerLabels.gallery":label(160),
  "content.footerLabels.events":label(160),
  "content.footerLabels.reviews":label(160),
  "content.footerLabels.reservationsHeading":label(160),
  "content.footerLabels.bookTable":label(160),
  "content.footerLabels.privateDining":label(160),
  "content.footerLabels.contact":label(160),
  "content.footerLabels.openingHoursHeading":label(160),
  "content.footerLabels.findUsHeading":label(160),
  "content.footerLabels.copyrightSuffix":label(160)
}).partial().strict();
const changes = z.object({
  etag: z.string().regex(/^[a-f0-9]{64}$/),
  content: require("./website-content").content,
  options: appearance,
  brand:copy.optional(),tagline:copy.optional(),headline:copy.optional(),
  layout:z.enum(["default","split","stacked"]).optional(),
  colors:z.object(Object.fromEntries(colorIds.map(k=>[k,hex.optional()]))).strict(),
  sections:z.object({...Object.fromEntries(sectionIds.map(k=>[k,z.boolean().optional()])),
    order:z.array(z.enum(sectionIds)).length(sectionIds.length).refine(v=>new Set(v).size===sectionIds.length).optional()
  }).strict()
}).strict();
const website = z.object({
  options:appearance.optional(),
  brand:copy, tagline:copy, headline:copy, layout:z.enum(["default","split","stacked"]),
  colors:z.object(Object.fromEntries(colorIds.map(k=>[k,z.string().regex(/^#[0-9a-f]{6}$/i).optional()]))).strict(),
  sections:z.object({...Object.fromEntries(sectionIds.map(k=>[k,z.boolean()])),
    order:z.array(z.enum(sectionIds)).length(sectionIds.length).refine(v=>new Set(v).size===sectionIds.length)
  }).strict()
}).strict();
const quantity = z.number().int().min(0).max(1000000);
const quota = z.object({enabled:z.boolean(), limit:quantity}).strict();
const inheritedQuota = quota.extend({limit:quantity.nullable()});
const jobs = require("../utils/staff-jobs");
const staffAccess = z.object({
  propertyId:id, etag:z.string().regex(/^[a-f0-9]{64}$/),
  job:z.enum(Object.keys(jobs.presets)), staffId:id.optional(),
  rules:z.object(Object.fromEntries(Object.keys(jobs.tasks).map(k=>[k,z.boolean().optional()]))).strict()
}).strict().refine(input=>Object.entries(input.rules).every(([k,v])=>{
  const [,parent,only]=jobs.tasks[k];
  return (!only||only===input.job) && !(v && parent && input.rules[parent]===false);
}));
const release = z.discriminatedUnion("action", [
  z.object({action:z.literal("channels"), propertyId:id,domainId:uuid,ordering:z.boolean()}).strict(),
  z.object({action:z.literal("permissions"), propertyId:id, rules:z.object({
    items:quota, categories:quota, combos:quota, gallery:quota, rooms:inheritedQuota, staff:inheritedQuota,
    settings:z.object(Object.fromEntries(["profile","hours","restaurant","hotel","website","billing","advance"].map(k=>[k,z.boolean()]))).strict().optional()
  }).strict()}).strict(),
  z.object({action:z.literal("website"), propertyId:id, site:z.union([changes,website])}).strict(),
  z.object({action:z.literal("promotions"), propertyId:id, allow:z.boolean()}).strict(),
  z.object({action:z.literal("publish"),propertyId:id,domainId:uuid,hostname:z.string().min(4).max(240),
    ordering:z.boolean(),ownerApproved:z.literal(true),commercialActivation:z.literal(true).optional()}).strict(),
  ...["review","withdraw","restore"].map(action=>z.object({action:z.literal(action),propertyId:id}).strict())
]);
const privateOperations = z.object({
  propertyId: id, etag: z.string().regex(/^[a-f0-9]{64}$/),
  client: z.object({propertySlug: z.string().min(1).max(120), verified:z.literal(true)}).strict().optional(),
  settings: z.object({
    roomBooking: z.boolean(), staffOrdering: z.boolean(), roomService: z.boolean(),
    combinedBilling: z.boolean(), foodReports: z.boolean(), roomReports: z.boolean(),
    combinedReports: z.boolean()
  }).strict()
}).strict();
const operations = Object.freeze({
  overview: z.object({}).strict(),
  "tenants.list": z.object({ search: z.string().max(160).optional(), state: z.string().max(40).optional() }).strict(),
  "tenants.get": tenant,
  "tenants.create": z.object({ tenantKey: z.string().regex(/^[a-z0-9][a-z0-9-]{0,79}$/), displayName: word,
    businessType: z.enum(["hotel", "restaurant", "hotel_restaurant"]),
    property: z.object({ slug: z.string().regex(/^[a-z0-9][a-z0-9-]{0,118}[a-z0-9]$|^[a-z0-9]$/), name: word }).strict() }).strict(),
  "onboarding.save": z.object({ tenantId: uuid, step: z.string().min(1).max(40), revision,
    values: z.record(z.string().max(80), z.json()) }).strict(),
  "readiness.get": tenant,
  "lifecycle.transition": z.union([
    z.object({tenantId:uuid,reason,staffAccess}).strict(),
    z.object({tenantId:uuid,reason,enrollment:z.object({
      propertyId:id,slug:z.string().regex(/^[a-z0-9][a-z0-9-]{0,119}$/),
      businessType:z.enum(["hotel","restaurant","hotel_restaurant"]),review:z.string().regex(/^[a-f0-9]{64}$/),
      ownerConfirmed:z.literal(true),preserveAccess:z.literal(true)
    }).strict()}).strict(),
    z.object({ tenantId: uuid, revision, state: z.enum(["draft", "configuring", "ready_for_review", "approved_for_test", "blocked", "suspended", "archived"]), reason,
    operations: privateOperations.optional(), release: release.optional() }).strict().refine(input =>
      (!input.operations && !input.release) || (input.state === "approved_for_test" && !(input.operations && input.release))),
  ]),
  "owner.assign": z.object({ tenantId: uuid, propertyId: id, ownerId: id, reason }).strict(),
  "plans.list": z.object({}).strict(),
  "plans.create": z.object({ code: z.string().regex(/^[a-z0-9][a-z0-9_-]{1,49}$/), name: z.string().trim().min(2).max(120), amountMinor: z.number().int().min(0).max(1000000000000),
    currency: z.literal("INR"), interval: z.enum(["month", "year"]), trialDays: z.number().int().min(0).max(366),
    graceDays: z.number().int().min(0).max(90), taxBps: z.number().int().min(0).max(10000), taxReviewed: z.boolean(),
    capabilities: z.object({ pms: z.boolean(), pos: z.boolean(), qr_ordering: z.boolean(), reporting: z.boolean(), website: z.boolean() }).strict(),
    limits: z.object({ properties: z.number().int().min(1).max(10000), rooms: z.number().int().min(0).max(1000000),
      outlets: z.number().int().min(0).max(1), staff: z.number().int().min(1).max(1000000) }).strict() }).strict(),
  "plans.retire": z.object({ planVersionId: uuid, reason }).strict(),
  "subscriptions.assign": z.object({ tenantId: uuid, planVersionId: uuid, mode: z.enum(["trial", "paid", "complimentary"]), reason }).strict(),
  "subscriptions.change": z.union([
    z.object({ tenantId:uuid, planVersionId:uuid, mode:z.enum(["trial","paid","complimentary"]),reason }).strict(),
    z.object({tenantId:uuid,planVersionId:uuid,contractId:uuid,mode:z.literal("offline"),amountMinor:z.number().int().positive().max(2000000000000),
      reference:z.string().trim().regex(/^[A-Za-z0-9][A-Za-z0-9._/-]{5,63}$/),method:z.enum(["bank","cash","upi","cheque"]),confirmed:z.literal(true),reason}).strict()
  ]),
  "subscriptions.cancel": z.object({ tenantId: uuid, reason }).strict(),
  "trials.extend": z.object({ tenantId: uuid, until: z.string().datetime(), reason }).strict(),
  "invoices.create": z.object({ tenantId: uuid, periodKey: z.string().regex(/^[a-zA-Z0-9_-]{1,60}$/) }).strict(),
  "invoices.credit": z.object({ tenantId: uuid, invoiceId: uuid, amountMinor: z.number().int().positive().max(2000000000000), reason }).strict(),
  "payments.record": z.object({ tenantId: uuid, invoiceId: uuid, paymentId: z.string().regex(/^mock_[a-zA-Z0-9_-]{1,100}$/), eventId: z.string().regex(/^mock_[a-zA-Z0-9_-]{1,100}$/),
    amountMinor: z.number().int().min(0).max(2000000000000), currency: z.literal("INR"), mode: z.literal("test"), provider: z.literal("mock"), status: z.enum(["captured", "failed"]) }).strict(),
  "domains.claim": z.object({ tenantId: uuid, propertyId: id, hostname: z.string().min(4).max(253), kind: z.enum(["custom", "platform"]) }).strict(),
  "domains.verify": z.union([
    z.object({tenantId:uuid,domainId:uuid,evidenceDigest:z.string().regex(/^[a-f0-9]{64}$/),simulation:z.literal(true)}).strict(),
    z.object({tenantId:uuid,domainId:uuid,simulation:z.literal(false)}).strict()
  ]),
  "usage.get": tenant,
  "support.grant": z.object({ tenantId: uuid, propertyId: id, adminUserId: id,
    capabilities: z.array(z.enum(["configuration.read", "usage.read", "readiness.read"])).min(1).max(3), expiresAt: z.string().datetime(), reason }).strict(),
  "support.revoke": z.object({ tenantId: uuid, grantId: uuid, reason }).strict(),
  "audit.list": z.object({ tenantId: uuid.optional() }).strict()
});

const READ_OPERATIONS = new Set(["overview", "tenants.list", "tenants.get", "plans.list", "readiness.get", "usage.get", "audit.list"]);
const SENSITIVE_OPERATIONS = new Set(["lifecycle.transition", "owner.assign", "plans.create", "plans.retire", "subscriptions.assign", "subscriptions.change",
  "subscriptions.cancel", "trials.extend", "invoices.credit", "domains.verify", "support.grant", "support.revoke", "payments.record"]);

function parseCommand(input, { stepup = false } = {}) {
  const envelope = z.object({ operation: z.string().max(60), payload: z.record(z.string(), z.json()),
    ...(stepup ? { password: z.string().min(8).max(256) } : { idempotencyKey: key.optional(), stepupToken: z.string().min(16).max(200).optional() }) }).strict().parse(input);
  const schema = Object.hasOwn(operations, envelope.operation) && operations[envelope.operation];
  if (!schema) throw Object.assign(new Error("Unknown control-plane operation"), { code: "TASK8_OPERATION_INVALID" });
  if (Buffer.byteLength(JSON.stringify(envelope.payload)) > 32768) throw Object.assign(new Error("Configuration is too large"), { code: "TASK8_INPUT_INVALID" });
  const payload = schema.parse(envelope.payload);
  if (stepup && !SENSITIVE_OPERATIONS.has(envelope.operation)) throw Object.assign(new Error("Operation does not use this proof"), { code: "TASK8_OPERATION_INVALID" });
  if (!stepup && !READ_OPERATIONS.has(envelope.operation) && !envelope.idempotencyKey) throw Object.assign(new Error("An idempotency key is required"), { code: "TASK8_IDEMPOTENCY_REQUIRED" });
  return { ...envelope, payload };
}

const ownerSchema = z.object({ tenantId: uuid, propertyId: id, displayName: word,
  password: z.string().min(8).max(256), idempotencyKey: key }).strict();

const recoverySchema = z.object({tenantId:uuid,propertyId:id,password:z.string().min(8).max(256),identityChecked:z.literal(true)}).strict();

module.exports = { recoverySchema, operations, parseCommand, ownerSchema, READ_OPERATIONS, SENSITIVE_OPERATIONS };
