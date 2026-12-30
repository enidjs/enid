/**
 * The script of Enid Auth's own pages (plan Task 5.1), served at /_enid/auth/client.js under a
 * Content-Security-Policy of script-src 'self'. It is a fixed string: nothing from a request or the
 * database is ever written into it, and it writes data into the page only as text (textContent,
 * never innerHTML). Tokens from email links are read from the URL fragment, which no server sees,
 * and removed from the address bar before anything else happens (P9).
 */
export const CLIENT_JS = String.raw`"use strict";
(function () {
  var page = document.body.getAttribute("data-page");
  var next = document.body.getAttribute("data-next") || "/";
  function csrf() {
    var m = document.cookie.match(/(?:^|; )__Host-enid-csrf=([A-Za-z0-9_-]{43})/);
    return m ? m[1] : "";
  }
  function b64urlToBuf(s) {
    var b = atob(s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4));
    var out = new Uint8Array(b.length);
    for (var i = 0; i < b.length; i++) out[i] = b.charCodeAt(i);
    return out.buffer;
  }
  function bufToB64url(buf) {
    var bytes = new Uint8Array(buf), s = "";
    for (var i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
    return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  }
  function post(route, body) {
    return fetch("/_enid/auth/" + route, {
      method: "POST",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json", "X-Enid-CSRF": csrf() },
      body: JSON.stringify(body || {}),
    }).then(function (r) {
      return r.json().then(function (j) { return { status: r.status, body: j }; }, function () { return { status: r.status, body: {} }; });
    });
  }
  function say(text, kind) {
    var el = document.getElementById("notice");
    if (!el) return;
    el.textContent = text || "";
    el.className = "notice " + (kind || "");
  }
  // A same-site path only, like safeNext on the server: no "//", no backslash, no control characters.
  function go(to) {
    location.assign(typeof to === "string" && /^\/(?![\/\\])[^\\\u0000-\u001f\u007f]*$/.test(to) ? to : "/");
  }
  function creationOptions(o) {
    var p = Object.assign({}, o);
    p.challenge = b64urlToBuf(o.challenge);
    p.user = Object.assign({}, o.user, { id: b64urlToBuf(o.user.id) });
    p.excludeCredentials = (o.excludeCredentials || []).map(function (c) { return Object.assign({}, c, { id: b64urlToBuf(c.id) }); });
    return p;
  }
  function requestOptions(o) {
    var p = Object.assign({}, o);
    p.challenge = b64urlToBuf(o.challenge);
    p.allowCredentials = [];
    return p;
  }
  function attestationJSON(c) {
    if (typeof c.toJSON === "function") return c.toJSON();
    return {
      id: c.id, rawId: bufToB64url(c.rawId), type: c.type, authenticatorAttachment: c.authenticatorAttachment || null,
      clientExtensionResults: c.getClientExtensionResults ? c.getClientExtensionResults() : {},
      response: {
        clientDataJSON: bufToB64url(c.response.clientDataJSON),
        attestationObject: bufToB64url(c.response.attestationObject),
        transports: c.response.getTransports ? c.response.getTransports() : [],
      },
    };
  }
  function assertionJSON(c) {
    if (typeof c.toJSON === "function") return c.toJSON();
    return {
      id: c.id, rawId: bufToB64url(c.rawId), type: c.type, authenticatorAttachment: c.authenticatorAttachment || null,
      clientExtensionResults: c.getClientExtensionResults ? c.getClientExtensionResults() : {},
      response: {
        clientDataJSON: bufToB64url(c.response.clientDataJSON),
        authenticatorData: bufToB64url(c.response.authenticatorData),
        signature: bufToB64url(c.response.signature),
        userHandle: c.response.userHandle ? bufToB64url(c.response.userHandle) : null,
      },
    };
  }
  function fail(r) { say((r && r.body && r.body.error) || "Something went wrong. Try again.", "error"); }
  function day(iso) { return new Date(iso).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" }); }
  function noPasskeys() { return !window.PublicKeyCredential || !navigator.credentials; }

  function signInWithPasskey() {
    if (noPasskeys()) return say("This browser cannot use passkeys. Try an up-to-date browser, or sign in another way, below.", "error");
    say("Waiting for your passkey. Follow what your device shows.");
    post("passkey/sign-in/options").then(function (r) {
      if (r.status !== 200) return fail(r);
      return navigator.credentials.get({ publicKey: requestOptions(r.body.publicKey) }).then(function (c) {
        return post("passkey/sign-in/verify", { credential: assertionJSON(c), next: next });
      }).then(function (v) { if (v.status === 200) go(v.body.next); else fail(v); });
    }).catch(function () { say("No passkey was used, and nothing has changed. Press the button to try again. If you have no passkey, see what to do below.", "error"); });
  }
  function addPasskey(after) {
    if (noPasskeys()) return say("This browser cannot make passkeys. Open this page in an up-to-date browser.", "error");
    post("passkey/register/options").then(function (r) {
      if (r.status !== 200) {
        if (r.body && r.body.stepUp) return go(r.body.stepUp);
        return fail(r);
      }
      return navigator.credentials.create({ publicKey: creationOptions(r.body.publicKey) }).then(function (c) {
        var label = document.getElementById("passkey-label");
        return post("passkey/register/verify", { credential: attestationJSON(c), label: label && label.value ? label.value : undefined });
      }).then(function (v) { if (v.status === 201) { say("Passkey added. Use it the next time you sign in.", "done"); if (after) after(); } else { fail(v); if (after && v.body && v.body.reason === "agents_not_ended") after(); } });
    }).catch(function () { say("No passkey was made. Nothing has changed. Press the button to try again.", "error"); });
  }
  function takeFragmentToken() {
    var m = /^#t=(enid_e_[A-Za-z0-9_-]{43})$/.exec(location.hash);
    if (location.hash) history.replaceState(null, "", location.pathname + location.search);
    return m ? m[1] : null;
  }
  function showCodes(codes) {
    var list = document.getElementById("codes");
    var box = document.getElementById("codes-box");
    if (!list || !box) return;
    while (list.firstChild) list.removeChild(list.firstChild);
    codes.forEach(function (c) { var li = document.createElement("li"); li.textContent = c; list.appendChild(li); });
    box.hidden = false;
  }
  function on(id, ev, fn) { var el = document.getElementById(id); if (el) el.addEventListener(ev, fn); }

  if (page === "sign-in") {
    on("passkey", "click", signInWithPasskey);
    on("email-form", "submit", function (e) {
      e.preventDefault();
      var email = document.getElementById("email").value;
      var lost = document.getElementById("lost") && document.getElementById("lost").checked;
      post("email/start", { email: email, intent: lost ? "recover" : "sign_in", next: next }).then(function (r) {
        if (r.status === 202) say(r.body.message, "done"); else fail(r);
      });
    });
    on("code-form", "submit", function (e) {
      e.preventDefault();
      post("recovery/verify", { code: document.getElementById("code").value, next: next }).then(function (r) {
        if (r.status === 200) go(r.body.next); else fail(r);
      });
    });
  }
  if (page === "email") {
    var token = takeFragmentToken();
    if (!token) say("This link is not complete, so it cannot sign you in. Open it from the email again, or ask for a new one.", "error");
    else post("email/verify", { token: token, next: next }).then(function (r) { if (r.status === 200) go(r.body.next); else fail(r); });
  }
  if (page === "host") {
    var hostToken = takeFragmentToken();
    if (!hostToken) say("This way in is not complete, so it cannot sign you in. Open the site again, with the link below.", "error");
    else post("host/verify", { token: hostToken, next: next }).then(function (r) { if (r.status === 200) go(r.body.next); else fail(r); }, function () { fail(); });
  }
  if (page === "enroll") {
    var enrollToken = takeFragmentToken();
    if (!enrollToken) say("This link is not complete, so you cannot make a passkey yet. Open your whole invitation link again. If that does not work, ask for a new one.", "error");
    on("enroll", "click", function () {
      if (!enrollToken) return;
      if (noPasskeys()) return say("This browser cannot make passkeys. Open your invitation link in an up-to-date browser.", "error");
      post("enroll/options", { token: enrollToken }).then(function (r) {
        if (r.status !== 200) return fail(r);
        return navigator.credentials.create({ publicKey: creationOptions(r.body.publicKey) }).then(function (c) {
          var name = document.getElementById("display-name").value;
          return post("enroll/verify", { token: enrollToken, credential: attestationJSON(c), displayName: name || undefined });
        }).then(function (v) {
          if (v.status !== 201) return fail(v);
          document.getElementById("enroll-box").hidden = true;
          showCodes(v.body.recoveryCodes);
          on("codes-saved", "click", function () { go(v.body.next); });
        });
      }).catch(function () { say("No passkey was made. Press the button to try again.", "error"); });
    });
  }
  if (page === "account") {
    function load() {
      fetch("/_enid/auth/me", { credentials: "same-origin" }).then(function (r) { return r.json().then(function (j) { return { status: r.status, body: j }; }); }).then(function (r) {
        if (r.status !== 200) return go("/_enid/sign-in?next=" + encodeURIComponent("/_enid/account"));
        var a = r.body.account;
        document.getElementById("who").textContent = "Signed in as " + (a.displayName || a.email || "yourself") + (a.role ? " (" + a.role + ")" : "");
        document.getElementById("codes-left").textContent = String(r.body.recoveryCodesLeft);
        var pk = document.getElementById("passkeys");
        while (pk.firstChild) pk.removeChild(pk.firstChild);
        r.body.passkeys.forEach(function (p) {
          var li = document.createElement("li");
          li.textContent = p.label + ", added " + day(p.createdAt);
          var b = document.createElement("button");
          b.type = "button";
          b.textContent = "Remove";
          b.addEventListener("click", function () {
            post("passkeys/remove", { id: p.id }).then(function (x) { if (x.status === 200) load(); else if (x.body && x.body.stepUp) go(x.body.stepUp); else fail(x); });
          });
          li.appendChild(b);
          pk.appendChild(li);
        });
        var ss = document.getElementById("sessions");
        while (ss.firstChild) ss.removeChild(ss.firstChild);
        r.body.sessions.forEach(function (s) {
          var li = document.createElement("li");
          li.textContent = (s.current ? "This device: " : "") + (s.userAgent || "A browser") + ", signed in on " + day(s.createdAt) + ", " + s.createdAt.slice(11, 16) + " UTC";
          if (!s.current) {
            var b = document.createElement("button");
            b.type = "button";
            b.textContent = "Sign out there";
            b.addEventListener("click", function () { post("sessions/revoke", { id: s.id }).then(function () { load(); }); });
            li.appendChild(b);
          }
          ss.appendChild(li);
        });
      });
    }
    load();
    if (/[?&]add-passkey=1/.test(location.search)) say("You are signed in. Add a passkey now, so you can sign in without a link or a code next time.", "done");
    on("add-passkey", "click", function () { addPasskey(load); });
    on("new-codes", "click", function () {
      post("recovery/codes").then(function (r) { if (r.status === 200) showCodes(r.body.recoveryCodes); else if (r.body && r.body.stepUp) go(r.body.stepUp); else fail(r); });
    });
    on("sign-out", "click", function () { post("sign-out").then(function () { go("/"); }); });
    on("sign-out-all", "click", function () { post("sessions/revoke", { all: true }).then(function (r) { if (r.status === 200) go("/"); else fail(r); }, function () { fail(); }); });
  }
})();
`;

/** The message sticks to the top while the page scrolls, so one about a form further down is seen on a phone. */
export const STYLE_CSS = `:root{--ink:#1a1a1a;--soft:#555;--page:#fafafa;--card:#fff;--line:#ddd;--edge:#767676;--accent:#0b57d0;--on-accent:#fff;--danger:#b3261e;--bad:#fdecea;--good:#e7f4e8}
*{box-sizing:border-box}body{font:16px/1.5 system-ui,sans-serif;margin:0;color:var(--ink);background:var(--page)}
main{max-width:760px;margin:0 auto;padding:32px 16px}h1{font-size:26px;line-height:1.25;margin:0 0 12px;overflow-wrap:anywhere}h2{font-size:19px;line-height:1.3;margin:0 0 8px}
p{margin:0 0 12px;overflow-wrap:anywhere}.lead{margin:0 0 20px}section{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:16px;margin:0 0 16px}
section>:last-child,form>:last-child{margin-bottom:0}a{color:var(--accent)}
button{font:inherit;min-height:44px;padding:8px 18px;border:1px solid var(--edge);border-radius:8px;background:var(--card);color:var(--ink);cursor:pointer}
a.button{display:inline-flex;align-items:center;min-height:44px;padding:8px 18px;border:1px solid var(--edge);border-radius:8px;text-decoration:none}
details{margin:0 0 16px}summary{cursor:pointer;min-height:44px;padding:10px 0}details>:nth-child(2){margin-top:8px}
button.primary,a.primary{background:var(--accent);border-color:var(--accent);color:var(--on-accent);font-weight:600}button.danger{color:var(--danger);border-color:var(--danger)}
input[type=email],input[type=text]{display:block;width:100%;max-width:360px;min-height:44px;margin:0 0 12px;padding:8px 12px;font:inherit;color:inherit;background:var(--card);border:1px solid var(--edge);border-radius:8px}
label{display:block;margin:0 0 4px}label.check{display:flex;gap:10px;align-items:flex-start;min-height:44px;padding:8px 0;margin:0 0 8px;cursor:pointer}label.check input{flex:none;width:20px;height:20px;margin:2px 0 0}
:focus-visible{outline:3px solid #f9a825;outline-offset:2px}
.notice{position:sticky;top:0;margin:0;overflow-wrap:anywhere}.notice:not(:empty){margin:0 0 16px;padding:12px 16px;border:1px solid var(--line);border-left-width:4px;border-radius:10px;background:var(--card)}
.notice.error:not(:empty){border-color:var(--danger);background:var(--bad)}.notice.done:not(:empty){border-color:#2e7d32;background:var(--good)}
ul{list-style:none;margin:0 0 12px;padding:0}li{overflow-wrap:anywhere}.rows li{display:flex;flex-wrap:wrap;gap:8px 16px;align-items:center;justify-content:space-between;min-height:44px;padding:8px 0;border-bottom:1px solid var(--line)}
.codes{display:grid;grid-template-columns:repeat(auto-fit,minmax(230px,1fr));gap:4px 16px}.codes li{font-family:ui-monospace,monospace}
.muted{color:var(--soft);font-size:14px}[hidden]{display:none}
@media (prefers-color-scheme: dark){:root{color-scheme:dark;--ink:#eee;--soft:#b5b5b5;--page:#121212;--card:#1e1e1e;--line:#3a3a3a;--edge:#8c8c8c;--accent:#8ab4f8;--on-accent:#10203a;--danger:#ff8a80;--bad:#3a1f1d;--good:#1c3320}}`;
