"use strict";
const {test}=require("node:test"),assert=require("node:assert/strict");
const {tableSchedule,reservationPolicy}=require("../utils/table-schedule");
const {content}=require("../saas/website-content");
const {operations}=require("../saas/protocol");
const now=new Date("2026-12-21T10:15:00Z"),day="2026-12-21";
test("website edits are scoped and cannot mutate activation, payment, or arbitrary HTML",()=>{
 const site={etag:"a".repeat(64),content:{"about.paragraphs":["Our restaurant"],"theme.seo.menu.title":"Our menu",
   "location.mapEmbedUrl":"https://www.google.com/maps/embed?pb=example"},options:{},colors:{},sections:{menu:true}};
 const validate=body=>operations["lifecycle.transition"].safeParse({
   tenantId:"91575ba5-ad25-4ee7-8f67-9042feb830e9",revision:1,state:"approved_for_test",reason:"Update our menu",
   release:{action:"website",propertyId:"1",site:body}}).success;
 assert(validate(site));
 for(const change of [{etag:"bad"},{ordering:true},{sections:{checkout:true}},{options:{"payment.enabled":true}},
   {content:{"about.title":"<h1>Example</h1>"}},{content:{"theme.payment.deliveryCharge":10}},
   {content:{"hero.stats":[{value:"1",label:"2",bad:true}]}},{content:{"location.mapEmbedUrl":"https://not-google.invalid/maps/embed"}},
   {content:{"social.facebook":"https://facebook.com@other.invalid/path"}},{content:{"theme.seo.home.image":"javascript:bad"}},
   {content:{"reservation.guestGroups":["a","a"]}},{content:{"theme.pages":[{title:"FAQ",body:"<script>"}]}}])
    assert.equal(validate({...site,...change}),false,JSON.stringify(change));
});
test("opening hours follow local time, temporary closure and overnight cutoffs",()=>{
 assert.equal(tableSchedule({},day,now).slots.length,9);
 const week=Array.from({length:7},()=>({closed:true}));
 week[0]={open:"22:00",close:"01:00"};
 const hotel={business:{hours:{week,zone:"Asia/Kolkata"}}};
 assert.deepEqual(tableSchedule(hotel,day,now).slots,["10:00 PM","10:30 PM","11:00 PM","11:30 PM"]);
 assert.deepEqual(tableSchedule(hotel,"2026-12-22",now).slots,["12:00 AM","12:30 AM"]);
 assert.equal(tableSchedule(hotel,"2026-12-22",new Date("2026-12-21T18:35Z")).slots.length,1);
 assert.equal(tableSchedule(hotel,"2026-02-30",now).slots.length,0);
 hotel.business.hours.closed=true;
 assert.deepEqual(tableSchedule(hotel,day,now).slots,[]);
});
test("reservation validation rechecks schedule, party size and occasion against current profile",async()=>{
 const schedule={mode:"custom",start:"16:15",end:"18:00",interval:15};
 assert(content.safeParse({"reservation.schedule":schedule}).success);
 assert(!content.safeParse({"reservation.schedule":{...schedule,start:"24:10"}}).success);
 const data={theme:{business:{restaurant:{open:"16:30",close:"17:00"}}},reservation:{schedule,guestGroups:["2"],occasions:["Other"]}};
 const db={from(){return this},select(){return this},eq(){return this},maybeSingle(){return {data}}};
 const run=extra=>reservationPolicy(db,"sample",{date:day,time:"4:45 PM",guests:"2",occasion:"Other",...extra},now);
 assert.equal(await run({}),null);assert.match(await run({time:"4:15 PM"}),/unavailable/);
 assert.match(await run({time:"5:00 PM"}),/unavailable/);assert.match(await run({guests:"7"}),/group/);
 assert.match(await run({occasion:"X"}),/occasion/);
});
