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
  function noPasskeys() { return !window.PublicKeyCredential || !navigator.credentials; }

  function signInWithPasskey() {
    if (noPasskeys()) return say("This browser cannot use passkeys. Use an email link or a recovery code.", "error");
    say("Waiting for your passkey...");
    post("passkey/sign-in/options").then(function (r) {
      if (r.status !== 200) return fail(r);
      return navigator.credentials.get({ publicKey: requestOptions(r.body.publicKey) }).then(function (c) {
        return post("passkey/sign-in/verify", { credential: assertionJSON(c), next: next });
      }).then(function (v) { if (v.status === 200) go(v.body.next); else fail(v); });
    }).catch(function () { say("The passkey was not used. Try again.", "error"); });
  }
  function addPasskey(after) {
    if (noPasskeys()) return say("This browser cannot make passkeys.", "error");
    post("passkey/register/options").then(function (r) {
      if (r.status !== 200) {
        if (r.body && r.body.stepUp) return go(r.body.stepUp);
        return fail(r);
      }
      return navigator.credentials.create({ publicKey: creationOptions(r.body.publicKey) }).then(function (c) {
        var label = document.getElementById("passkey-label");
        return post("passkey/register/verify", { credential: attestationJSON(c), label: label && label.value ? label.value : undefined });
      }).then(function (v) { if (v.status === 201) { say("Passkey added.", "done"); if (after) after(); } else { fail(v); if (after && v.body && v.body.reason === "agents_not_ended") after(); } });
    }).catch(function () { say("The passkey was not made. Try again.", "error"); });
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
    if (!token) say("This link is not complete. Open it from the message again, or ask for a new one.", "error");
    else post("email/verify", { token: token, next: next }).then(function (r) { if (r.status === 200) go(r.body.next); else fail(r); });
  }
  if (page === "enroll") {
    var enrollToken = takeFragmentToken();
    if (!enrollToken) say("This link is not complete. Open it from the message again.", "error");
    on("enroll", "click", function () {
      if (!enrollToken) return;
      if (noPasskeys()) return say("This browser cannot make passkeys. Open the link in a browser that can.", "error");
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
      }).catch(function () { say("The passkey was not made. Try again.", "error"); });
    });
  }
  if (page === "account") {
    function load() {
      fetch("/_enid/auth/me", { credentials: "same-origin" }).then(function (r) { return r.json().then(function (j) { return { status: r.status, body: j }; }); }).then(function (r) {
        if (r.status !== 200) return go("/_enid/sign-in?next=" + encodeURIComponent("/_enid/account"));
        var a = r.body.account;
        document.getElementById("who").textContent = (a.displayName || a.email || "Your account") + (a.role ? " (" + a.role + ")" : "");
        document.getElementById("codes-left").textContent = String(r.body.recoveryCodesLeft);
        var pk = document.getElementById("passkeys");
        while (pk.firstChild) pk.removeChild(pk.firstChild);
        r.body.passkeys.forEach(function (p) {
          var li = document.createElement("li");
          li.textContent = p.label + " (added " + p.createdAt.slice(0, 10) + ") ";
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
          li.textContent = (s.userAgent || "A browser") + ", since " + s.createdAt.slice(0, 16).replace("T", " ") + (s.current ? " (this one)" : " ");
          if (!s.current) {
            var b = document.createElement("button");
            b.type = "button";
            b.textContent = "Sign out";
            b.addEventListener("click", function () { post("sessions/revoke", { id: s.id }).then(function () { load(); }); });
            li.appendChild(b);
          }
          ss.appendChild(li);
        });
      });
    }
    load();
    if (/[?&]add-passkey=1/.test(location.search)) say("Add a passkey now, so you can sign in without the link or code next time.", "done");
    on("add-passkey", "click", function () { addPasskey(load); });
    on("new-codes", "click", function () {
      post("recovery/codes").then(function (r) { if (r.status === 200) showCodes(r.body.recoveryCodes); else if (r.body && r.body.stepUp) go(r.body.stepUp); else fail(r); });
    });
    on("sign-out", "click", function () { post("sign-out").then(function () { go("/"); }); });
    on("sign-out-all", "click", function () { post("sessions/revoke", { all: true }).then(function (r) { if (r.status === 200) go("/"); else fail(r); }, function () { fail(); }); });
  }
})();
`;

export const STYLE_CSS = `body{font:15px/1.5 system-ui,sans-serif;margin:0;color:#1a1a1a;background:#fafafa}
main{max-width:560px;margin:0 auto;padding:32px 16px}h1{font-size:22px;margin:0 0 12px}h2{font-size:17px;margin:24px 0 8px}
section{background:#fff;border:1px solid #ddd;border-radius:8px;padding:16px;margin:0 0 16px}
button{padding:8px 14px;font:inherit;cursor:pointer}input[type=email],input[type=text]{width:100%;max-width:360px;padding:8px;font:inherit;box-sizing:border-box}
.notice{min-height:1.5em;margin:0 0 12px;overflow-wrap:anywhere}.error{color:#b00020}.done{color:#1b5e20}
ul{padding-left:20px}li{margin:4px 0;overflow-wrap:anywhere}.codes li{font-family:ui-monospace,monospace;font-size:16px}
.muted{color:#555;font-size:13px}label{display:block;margin:8px 0 4px}
@media (prefers-color-scheme: dark){body{color:#eee;background:#121212}section{background:#1e1e1e;border-color:#333}.muted{color:#aaa}.error{color:#ff8a80}.done{color:#a5d6a7}}`;
