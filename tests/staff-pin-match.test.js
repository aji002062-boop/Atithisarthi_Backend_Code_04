"use strict";
const {test} = require("node:test");
const assert = require("node:assert/strict");
const bcrypt = require("bcryptjs");
const {matchStaffPin} = require("../utils/staff-pin-match");
test("same bcrypt verification, stable principal ordering and request isolation", async ()=>{
  const rows = Array.from({length:7},(_,i)=>({id:i,pin_hash:bcrypt.hashSync("test"+i,4)}));
  rows.push({...rows[1],id:7});
  assert.equal(await matchStaffPin([], "test1"),null);
  assert.equal(await matchStaffPin([{pin_hash:""}], "test1"),null);
  const results = await Promise.all(["test6","test0","test1","not a match"].map(pin=>matchStaffPin(rows,pin)));
  assert.deepEqual(results,[rows[6],rows[0],rows[1],null]);
});

test("prewarmed staff verifiers accept existing bcrypt variants and reject mismatches", async () => {
  const {prepareStaffVerifiers} = require("../utils/staff-pin-match");
  prepareStaffVerifiers();
  prepareStaffVerifiers();
  const digest=bcrypt.hashSync("fixture-value", 5);
  for (const prefix of ["$2a$","$2b$","$2y$"]) {
    const row={pin_hash:prefix+digest.slice(4)};
    assert.equal(await matchStaffPin([row],"fixture-value"),row);
    assert.equal(await matchStaffPin([row],"different"),null);
  }
});
