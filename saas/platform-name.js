"use strict";

// Only a direct child of the platform zone is covered by the shared edge certificate.
const zone="servehotels.xyz";
const reserved=new Set(("www www2 admin api app saas login auth account accounts dashboard staff owner "+
  "support help billing pay payments checkout status dev staging test beta demo preview cdn assets static "+
  "mail mailer smtp pop pop3 imap webmail autodiscover autoconfig ftp sftp cpanel dns ns ns1 ns2 vpn "+
  "origin internal gateway backend frontend worker workers root localhost").split(" "));
function platformName(host) {
  if(typeof host!=="string" || !host.endsWith("."+zone)) return false;
  const label=host.slice(0,-zone.length-1);
  return /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label) && /[a-z]/.test(label) &&
    !label.includes("--") && !reserved.has(label);
}
module.exports={zone,platformName};
