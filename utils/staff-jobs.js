"use strict";

// Staff job labels are presets. Only explicit grants authorize work. Owner is
// an account type, never a selectable preset or an assignable permission.
const tasks = {
  rooms: ["View rooms & bookings"],
  book: ["Create bookings", "rooms"],
  advance: ["Record an advance at booking (if hotel policy allows)", "book"],
  stays: ["Confirm, check in & cancel stays", "rooms"],
  roomPay: ["Collect room payments", "rooms", "receptionist"],
  roomCheckout: ["Check out rooms", "rooms", "receptionist"],
  service: ["Create room service orders", "rooms"],
  orders: ["View food orders"],
  take: ["Take table orders & add items", "orders"],
  prepare: ["Kitchen · accept, prepare & mark ready"],
  serve: ["Waiter · pick up & serve"],
  cancel: ["Cancel open food orders", "orders"],
  bill: ["View food totals & issue bills", "orders"],
  collect: ["Mark food payments received", "bill"],
  support: ["Handle support requests"],
  reservations: ["Manage restaurant reservations"],
  reports: ["View sales reports"]
};
const presets = {
  receptionist: ["rooms","book","stays"],
  cashier: ["orders","bill","collect"],
  waiter: ["orders","take","serve","support"],
  kitchen: ["prepare"],
  manager: ["rooms","book","stays","service","orders","take","prepare","serve","cancel",
    "support","reservations","reports"]
};
function valid(job, rights) {
  return Object.hasOwn(presets,job) && Array.isArray(rights) && rights.length > 0 &&
    new Set(rights).size === rights.length && rights.every(key => typeof key === "string" &&
      Object.hasOwn(tasks,key) && (!tasks[key][2] || tasks[key][2] === job) &&
      (!tasks[key][1] || rights.includes(tasks[key][1])));
}
function assigned(row) {
  if (row.role !== "staff") return null;
  const saved = row.access_profile;
  if (saved != null) {
    if (!valid(saved.job,saved.rights)) throw new Error("Invalid staff access configuration");
    return {job:saved.job,rights:saved.rights};
  }
  // No financial, reporting, cancellation or manager privileges on migration.
  const old = row.kds_role || row.kitchenRole;
  if (old === "kitchen") return {job:"kitchen",rights:presets.kitchen};
  if (old === "expo") return {job:"waiter",rights:presets.waiter};
  if (old === "manager") return {job:"manager",rights:["orders","take","prepare","serve","support"]};
  if (row.department === "restaurant") return {job:"waiter",rights:presets.waiter};
  if (row.department === "kitchen") return {job:"kitchen",rights:presets.kitchen};
  return {job:"receptionist",rights:["rooms","book"]};
}
// The owner assignment stays intact. A denied parent closes its whole branch.
// A personal grant is valid only for the job the administrator reviewed.
function resolve(assignment, roleRules={}, member={}) {
  if (!assignment) return null;
  const {job,rights}=assignment;
  const individual=member.rules || {};
  if(!Object.keys(roleRules).length&&!Object.keys(individual).length)return assignment;
  const available=key=>{
    const [,parent,only]=tasks[key];
    if ((only && job!==only) || roleRules[key]===false || individual[key]===false) return false;
    if (parent && !available(parent)) return false;
    return rights.includes(key) || roleRules[key]===true ||
      (member.job===job && individual[key]===true);
  };
  return {job,rights:Object.keys(tasks).filter(available)};
}
function profile(row) {
  const base=assigned(row);
  if(!base || !row.staff_rules)return base;
  const {role,member}=row.staff_rules;
  if(!role || !member || typeof role!=="object" || typeof member!=="object")
    throw Error("Staff policy unavailable");
  return resolve(base,role,member);
}
function directory(data) {
  if(!data || !Array.isArray(data.members) || !data.rules)throw Error("Staff policy unavailable");
  const {roles={},staff={}}=data.rules;
  const members=data.members.map(row=>{
    const base=assigned(row);
    if(!base)throw Error("Invalid staff member");
    const effective=resolve(base,roles[base.job],staff[row.id]);
    return {id:row.id,name:row.name,active:row.active,job:base.job,assigned:base.rights,rights:effective.rights};
  });
  return {...data,members,presets,tasks};
}
function legacyRole(rights) {
  if (rights.includes("prepare")) return rights.includes("serve") ? "general" : "kitchen";
  return rights.includes("serve") ? "expo" : "general";
}

// Canonical route templates only. Several operations used to share a coarse
// permission. Matching that permission alone must never unlock another route.
const routes = new Map();
function allow(task, ...entries) {
  for (const entry of entries) routes.set(entry,task);
}
allow("session","GET /workday","POST /workday");
allow("session","GET /me","POST /logout","GET /notifications/stream","GET /notifications/summary",
  "POST /notifications/cards/:cardKey/acknowledge");
allow("rooms","GET /room-booking/rooms","GET /room-booking/operations","GET /room-booking/availability",
  "GET /room-booking/bookings","GET /room-booking/bookings/:id","GET /room-management/daily","GET /room-booking/advance-policy");
allow("book","POST /room-booking/bookings");
allow("stays","PATCH /room-booking/bookings/:id/status");
allow("roomPay","POST /room-booking/bookings/:id/payments");
allow("roomPay","GET /folios","POST /folios");
allow("roomCheckout","GET /folios/attention/:id");
allow("book","POST /folios/quote");
allow("roomCheckout","GET /room-booking/bookings/:id/checkout-summary",
  "POST /room-booking/bookings/:id/combined-checkout","GET /room-checkout-bill/bookings/:id",
  "POST /room-checkout-bill/bookings/:id/reprint","POST /room-checkout-bill/bookings/:id/audit");
allow("service","POST /room-service-orders");
allow("orders","GET /orders","GET /orders/table-activity","GET /orders/table-activity/:id","GET /orders/active-table");
allow("take","POST /orders","POST /orders/:id/items","GET /tables/floor","GET /tables/:id/availability");
allow("menu","GET /menu","GET /ordering-settings");
allow("board","GET /kds/orders","PATCH /kds/orders/:id/kitchen-status",
  "PATCH /kds/orders/:id/rounds/:sequence/kitchen-status");
allow("cancel","PATCH /orders/:id/status");
allow("bill","PATCH /orders/:id/mark-billed","PATCH /orders/:id/mark-family-billed",
  "GET /food-order-bill/format","GET /food-order-bill/orders/:id",
  "POST /food-order-bill/orders/:id/reprint","POST /food-order-bill/orders/:id/audit");
allow("collect","PATCH /orders/:id/mark-paid","PATCH /orders/:id/mark-family-paid");
allow("collect","GET /cashier/quote/:id","GET /cashier/receipt/:id","GET /cashier/shifts","POST /cashier/shifts");
allow("take","GET /operations/floor","POST /operations/floor");
allow("take","GET /orders/offline","POST /orders/offline");
allow("orders","GET /printing/orders","POST /printing/orders");
allow("board","GET /printing/board","POST /printing/board");
allow("bill","POST /printing/counter");
allow("collect","GET /operations/checks","POST /operations/checks");
allow("reports","GET /cashier/day");
allow("support","GET /support-requests","PATCH /support-requests/:id/status");
allow("reservations","GET /reservations","PATCH /reservations/:id/status");
allow("reports","GET /orders-reports","GET /orders-item-sales-reports","GET /reports/business","GET /room-management/reports/summary");
function taskFor(method, route) {
  return routes.get(method+" "+route.slice("/api/staff".length));
}
function allows(rights, task) {
  if (task==="session") return true;
  if (task==="board") return rights.includes("prepare") || rights.includes("serve");
  if (task==="menu") return rights.includes("take") || rights.includes("service");
  return !!task && rights.includes(task);
}
const policies = require("./staff-route-permissions").map(entry=>entry.split(" "));
function grants(principal) {
  const {rights} = profile(principal);
  const result = new Set();
  for (const [method,route,permission] of policies) {
    if (allows(rights,taskFor(method,route))) result.add(permission);
  }
  if (rights.includes("prepare")) result.add("kds.prepare");
  if (rights.includes("serve")) result.add("kds.serve");
  return result;
}
function hasDeskRight(req, right) {
  const access = req.staffUser?.access;
  return req.staffRole === "staff" && access?.job === "receptionist" &&
    access.rights?.includes("rooms") === true && access.rights.includes(right) &&
    (!req.staffPlan?.managed || req.staffPlan.capabilities?.pms === true);
}
module.exports={hasDeskRight,tasks,presets,valid,profile,assigned,resolve,directory,legacyRole,taskFor,allows,grants};
