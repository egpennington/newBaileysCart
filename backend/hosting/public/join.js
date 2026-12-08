// BC-PLAY-READY-01 R4a: the /join fallback page (PL decision B1). The invitation code travels in the
// URL fragment, which browsers never send to a server. This script only reads it, shows it, and
// removes it from the address bar and history. It makes no network request of any kind.
(function () {
  "use strict";
  var raw = window.location.hash.replace(/^#/, "");
  var compact = "";
  for (var i = 0; i < raw.length; i++) {
    var c = raw.charAt(i).toUpperCase();
    if (c === " " || c === "-") continue;
    if (c === "O") c = "0";
    else if (c === "I" || c === "L") c = "1";
    compact += c;
  }
  if (raw.length > 0) {
    window.history.replaceState(null, "", window.location.pathname);
  }
  document.addEventListener("DOMContentLoaded", function () {
    if (!/^[0-9A-HJKMNP-TV-Z]{16}$/.test(compact)) return;
    document.getElementById("code").textContent = compact.match(/.{4}/g).join("-");
    document.getElementById("with-code").classList.remove("hidden");
    document.getElementById("no-code").classList.add("hidden");
  });
})();
