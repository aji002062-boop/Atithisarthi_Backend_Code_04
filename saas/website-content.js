"use strict";
const {z}=require("zod");
const text=n=>z.string().trim().max(n).regex(/^[^<>\x00-\x1f\x7f]*$/);
const required=n=>text(n).min(1);
const link=(domains,path)=>text(2000).refine(value=>{
  if(!value)return true;
  try{
    const url=new URL(value);
    return url.protocol==="https:"&&!url.username&&!url.password&&!url.port&&
      (!domains||domains.includes(url.hostname))&&(!path||path.test(url.pathname));
  }catch{return false;}
});
const icon=text(75).regex(/^(?:fa[srb]? |fa-solid |fa-regular )?fa-[a-z0-9-]+$|^$/);
const clock=z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/);
const types={
  image:link(),embed:link(["www.google.com","maps.google.com","google.com"],/^\/maps(?:\/embed(?:\/|$)|\/?$)/),
  map:link(["www.google.com","google.com","maps.google.com","maps.app.goo.gl","www.google.co.in"]),
  facebook:link(["facebook.com","www.facebook.com"]),instagram:link(["instagram.com","www.instagram.com"]),
  youtube:link(["youtube.com","www.youtube.com","youtu.be"]),
  email:z.union([z.literal(""),z.string().email().max(254)]),phone:text(26).regex(/^[+()0-9 .-]{6,26}$|^$/),
  stats:z.array(z.object({value:required(80),label:required(120)}).strict()).max(8),
  cards:z.array(z.object({icon,title:required(160),text:text(600)}).strict()).max(12),
  highlights:z.array(z.object({icon,title:required(160),value:text(320)}).strict()).max(12),
  paragraphs:z.array(required(2000)).max(12),
  choices:z.array(required(80)).min(1).max(20).refine(a=>a.length===new Set(a).size),
  pages:z.array(z.object({title:required(80),body:z.string().trim().min(1).max(3000).regex(/^[^<>\x00-\x09\x0b-\x1f]*$/)}).strict()).max(8)
    .refine(a=>a.length===new Set(a.map(p=>p.title.toLowerCase())).size),
  schedule:z.object({mode:z.enum(["auto","custom"]),start:clock,end:clock,interval:z.union([z.literal(15),z.literal(30),z.literal(60)])}).strict()
};
const content=z.object({
  "branding.logoTextSecondary":text(160),
  "branding.logoUrl":types.image,
  "hero.titleLine2":text(160),
  "hero.titleLine3":text(160),
  "hero.backgroundImageUrl":types.image,
  "hero.backgroundImageAlt":text(300),
  "hero.stats":types.stats,
  "about.eyebrow":text(160),
  "about.title":text(200),
  "about.paragraphs":types.paragraphs,
  "about.features":types.highlights,
  "about.primaryImageUrl":types.image,
  "about.primaryImageAlt":text(300),
  "about.secondaryImageUrl":types.image,
  "about.secondaryImageAlt":text(300),
  "events.eyebrow":text(160),
  "events.title":text(200),
  "events.subtitle":text(600),
  "events.cards":types.cards,
  "reservation.eyebrow":text(160),
  "reservation.title":text(200),
  "reservation.subtitle":text(600),
  "reservation.schedule":types.schedule,
  "reservation.guestGroups":types.choices,
  "reservation.occasions":types.choices,
  "reservation.success":text(240),
  "contact_section.eyebrow":text(160),
  "contact_section.title":text(200),
  "contact_section.subtitle":text(600),
  "contact.address":text(320),
  "contact.email":types.email,
  "contact.phone":types.phone,
  "location.city":text(100),
  "location.state":text(100),
  "location.mapLink":types.map,
  "location.mapEmbedUrl":types.embed,
  "footer.description":text(1200),
  "social.instagram":types.instagram,
  "social.facebook":types.facebook,
  "social.youtube":types.youtube,
  "theme.guest.galleryTitle":text(240),
  "theme.guest.galleryIntro":text(240),
  "theme.guest.reviewsTitle":text(240),
  "theme.guest.reviewsIntro":text(240),
  "theme.guest.roomsTitle":text(240),
  "theme.guest.roomsIntro":text(240),
  "theme.guest.roomsDescription":text(240),
  "theme.guest.cartTitle":text(240),
  "theme.guest.orderHint":text(240),
  "theme.guest.addressHint":text(240),
  "theme.guest.contactSuccess":text(240),
  "theme.guest.eventSuccess":text(240),
  "theme.guest.eventsQuestion":text(80),
  "theme.guest.reservationQuestion":text(80),
  "theme.guest.contactQuestion":text(80),
  "theme.guest.eventTypes":types.choices.refine(items=>items.every(v=>v.length>=2)),
  "theme.pages":types.pages,
  "theme.seo.home.title":text(120),
  "theme.seo.home.description":text(320),
  "theme.seo.home.keywords":text(300),
  "theme.seo.home.image":types.image,
  "theme.seo.menu.title":text(120),
  "theme.seo.menu.description":text(320),
  "theme.seo.menu.keywords":text(300),
  "theme.seo.menu.image":types.image,
  "theme.seo.rooms.title":text(120),
  "theme.seo.rooms.description":text(320),
  "theme.seo.rooms.keywords":text(300),
  "theme.seo.rooms.image":types.image
}).partial().strict();
module.exports={content};
