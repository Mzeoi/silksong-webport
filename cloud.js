// LOGIN button (top right) and cloud saves. Loaded by home.html and by the build pages, before the
// Unity loader. The Worker keeps one account and the saves in a private GitHub repository (worker.js, /api/*).
//
// The game keeps its save files in IndexedDB "/idbfs" (Emscripten IDBFS: store FILE_DATA, key = path,
// value = {timestamp, mode, contents}). Unity copies that database into memory when it starts and
// writes the memory copy back over it every few seconds, so cloud saves can only be merged in before
// Unity starts: the build pages wait for window.hksCloudReady before they load the game.
//   pull: cloud files that are missing locally or newer than the local copy are written to IndexedDB;
//   push: the whole local set is uploaded every 60 s when it changed, and when the page is hidden.
(function () {
  var DB = "/idbfs", STORE = "FILE_DATA", DB_VERSION = 21;
  var isBuild = !!document.getElementById("unity-canvas");
  var user = null, lastSig = null, pushing = false;
  // merged: this page holds the cloud saves, so its local set may replace them. late: the game started
  // before the pull finished; Unity will overwrite IndexedDB, so this page neither merges nor pushes.
  var merged = false, late = false;

  // ---------- IndexedDB ----------
  function openDb() {
    return new Promise(function (resolve, reject) {
      var req = indexedDB.open(DB, DB_VERSION);
      req.onupgradeneeded = function (e) {
        var db = e.target.result, tx = e.target.transaction;
        var store = db.objectStoreNames.contains(STORE) ? tx.objectStore(STORE) : db.createObjectStore(STORE);
        if (!store.indexNames.contains("timestamp")) store.createIndex("timestamp", "timestamp", { unique: false });
      };
      req.onsuccess = function () { resolve(req.result); };
      req.onerror = function () { reject(req.error); };
    });
  }
  function readLocal() {
    return openDb().then(function (db) {
      return new Promise(function (resolve, reject) {
        var files = {};
        var tx = db.transaction(STORE, "readonly");
        tx.objectStore(STORE).openCursor().onsuccess = function (e) {
          var c = e.target.result;
          if (!c) return;
          files[c.key] = c.value;
          c.continue();
        };
        tx.oncomplete = function () { db.close(); resolve(files); };
        tx.onerror = function () { db.close(); reject(tx.error); };
      });
    });
  }
  function writeLocal(entries) {
    return openDb().then(function (db) {
      return new Promise(function (resolve, reject) {
        var tx = db.transaction(STORE, "readwrite"), store = tx.objectStore(STORE);
        Object.keys(entries).forEach(function (k) { store.put(entries[k], k); });
        tx.oncomplete = function () { db.close(); resolve(); };
        tx.onerror = function () { db.close(); reject(tx.error); };
      });
    });
  }

  // ---------- encoding ----------
  // IndexedDB may hold file contents as any typed array, an ArrayBuffer or a plain array: always encode
  // the raw bytes (String.fromCharCode on Int8/Uint16/... values would leave the Latin-1 range btoa needs).
  function bytesOf(x) {
    if (x instanceof Uint8Array) return x;
    if (x instanceof ArrayBuffer) return new Uint8Array(x);
    if (ArrayBuffer.isView(x)) return new Uint8Array(x.buffer, x.byteOffset, x.byteLength);
    if (typeof x === "string") return new TextEncoder().encode(x);
    return Uint8Array.from(x, function (v) { return v & 255; });
  }
  function toB64(bytes) {
    bytes = bytesOf(bytes);
    var s = "";
    for (var i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    return btoa(s);
  }
  function fromB64(str) {
    var s = atob(str), out = new Uint8Array(s.length);
    for (var i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
    return out;
  }
  function time(v) { return v instanceof Date ? v.getTime() : Number(v) || 0; }
  function signature(files) {
    return Object.keys(files).sort().map(function (k) {
      var f = files[k];
      return k + ":" + time(f.timestamp) + ":" + (f.contents ? (f.contents.byteLength != null ? f.contents.byteLength : f.contents.length) : -1);
    }).join("|");
  }

  // ---------- server ----------
  function api(path, options) {
    options = options || {};
    options.credentials = "same-origin";
    options.cache = "no-store";
    return fetch(new URL("/api/" + path, location.origin), options).then(function (r) {
      return r.json().catch(function () { return {}; }).then(function (data) {
        if (!r.ok) throw new Error(data.error || ("HTTP " + r.status));
        return data;
      });
    });
  }

  function pull() {
    return Promise.all([api("saves"), readLocal()]).then(function (res) {
      var cloud = res[0].files || {}, local = res[1], changed = {};
      Object.keys(cloud).forEach(function (k) {
        var f = cloud[k];
        if (local[k] && time(local[k].timestamp) >= f.t) return;
        var entry = { timestamp: new Date(f.t), mode: f.m };
        if (f.d != null) entry.contents = fromB64(f.d);
        changed[k] = entry;
      });
      var n = Object.keys(changed).length;
      if (late) throw new Error("cloud saves arrived after the game started; sync is off until reload");
      return (n ? writeLocal(changed) : Promise.resolve()).then(function () { merged = true; return n; });
    });
  }

  function push(beacon) {
    if (!user || !merged || pushing) return Promise.resolve();
    pushing = true;
    return readLocal().then(function (local) {
      var sig = signature(local);
      if (sig === lastSig) return;
      var files = {};
      Object.keys(local).forEach(function (k) {
        var f = local[k];
        files[k] = { t: time(f.timestamp), m: f.mode };
        if (f.contents) files[k].d = toB64(f.contents);
      });
      // Sent base64-encoded: GitHub stores it that way, so the Worker passes it on without work.
      var body = toB64(new TextEncoder().encode(JSON.stringify({ updated: Date.now(), files: files })));
      return api("saves", {
        method: "PUT",
        headers: { "Content-Type": "text/plain" },
        body: body,
        keepalive: !!beacon && body.length < 60000,
      }).then(function () {
        lastSig = sig;
        status("Saved to cloud " + new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }));
      });
    }).catch(function (e) {
      status("Cloud save failed: " + e.message);
      console.warn("[cloud]", e);
    }).then(function () { pushing = false; });
  }

  // ---------- UI ----------
  var css = document.createElement("style");
  css.textContent =
    "#hks-login{position:fixed;top:8px;right:8px;z-index:2147483647;display:flex;flex-direction:column;align-items:flex-end;gap:6px;" +
    "font:12px/1 -apple-system,system-ui,sans-serif;color:#eee}" +
    "#hks-login .row{display:flex;align-items:center;gap:6px}" +
    "#hks-login .glass{background:rgba(0,0,0,.6);-webkit-backdrop-filter:blur(6px);backdrop-filter:blur(6px)}" +
    "#hks-login button{all:unset;box-sizing:border-box;cursor:pointer;padding:9px 13px;letter-spacing:.06em;color:#eee}" +
    "#hks-login .row button,#hks-login .status{border-radius:999px}" +
    "#hks-login .row button:hover{background:rgba(40,40,40,.8)}" +
    "#hks-login .status{padding:9px 12px;color:#ccc}" +
    "#hks-login form{display:flex;flex-direction:column;gap:6px;padding:10px;border-radius:10px;width:180px}" +
    "#hks-login input{all:unset;box-sizing:border-box;padding:7px 9px;border-radius:6px;background:rgba(255,255,255,.12);color:#eee;font-size:13px}" +
    "#hks-login input::placeholder{color:#999}" +
    "#hks-login form button{text-align:center;border-radius:6px;background:rgba(255,255,255,.2)}" +
    "#hks-login form button:hover{background:rgba(255,255,255,.3)}" +
    "#hks-login .err{color:#f99}#hks-login .err:empty{display:none}" +
    "#hks-login [hidden]{display:none!important}";
  document.head.appendChild(css);

  var box = document.createElement("div");
  box.id = "hks-login";
  box.hidden = true;
  box.innerHTML =
    '<div class="row"><span class="status glass" hidden></span><button class="glass" type="button">LOGIN</button></div>' +
    '<form class="glass" hidden autocomplete="on">' +
    '<input name="username" placeholder="Username" autocomplete="username" required>' +
    '<input name="password" type="password" placeholder="Password" autocomplete="current-password" required>' +
    '<button type="submit">LOGIN</button><span class="err"></span></form>';
  var btn = box.querySelector(".row button"), statusEl = box.querySelector(".status");
  var form = box.querySelector("form"), err = box.querySelector(".err");

  function status(text) { statusEl.textContent = text || ""; statusEl.hidden = !text; }
  function render() {
    btn.textContent = user ? "LOGOUT" : "LOGIN";
    btn.title = user ? "Logged in as " + user : "";
    if (user) form.hidden = true;
  }

  // Unity listens for keys on window (capture phase) and calls preventDefault, which blocks typing in the
  // panel's inputs. This script runs before the Unity loader, so a capture listener on window added here
  // runs first and keeps key events aimed at the panel away from the game.
  ["keydown", "keyup", "keypress"].forEach(function (t) {
    window.addEventListener(t, function (e) {
      if (e.target && e.target.nodeType === 1 && box.contains(e.target)) e.stopImmediatePropagation();
    }, true);
  });

  btn.addEventListener("click", function () {
    if (!user) {
      form.hidden = !form.hidden;
      if (!form.hidden) form.username.focus();
      return;
    }
    if (!confirm("Log out? Your saves stay on this device; cloud sync stops.")) return;
    push().then(function () { return api("logout", { method: "POST" }); }).then(function () {
      user = null; lastSig = null; merged = false; status(""); render();
    });
  });

  form.addEventListener("submit", function (e) {
    e.preventDefault();
    err.textContent = "";
    api("login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: form.username.value, password: form.password.value }),
    }).then(function (data) {
      user = data.user;
      form.reset();
      render();
      // A running game would overwrite merged saves: reload so they are merged before it starts.
      if (isBuild) { status("Loading cloud saves…"); location.reload(); return; }
      status("Syncing…");
      return pull().then(function () { return push(); });
    }).catch(function (e2) { err.textContent = e2.message; });
  });

  function mount() { document.body.appendChild(box); }
  if (document.body) mount(); else document.addEventListener("DOMContentLoaded", mount);

  // ---------- start ----------
  // Resolves when the game may start: cloud saves merged, or no login, or the server did not answer in time.
  var ready = api("me").then(function (data) {
    box.hidden = false;                       // the API exists (Worker); a plain file server has none
    user = data.user;
    render();
    if (!user) return;
    status("Syncing…");
    return pull().then(function (n) {
      status(n ? "Loaded " + n + " file(s) from cloud" : "Cloud saves up to date");
      if (!isBuild) return push();
    });
  }).catch(function (e) {
    if (user) status("Cloud sync failed");
    console.warn("[cloud]", e);
  });
  var timeout = new Promise(function (resolve) { setTimeout(function () { late = isBuild; resolve(); }, 15000); });
  window.hksCloudReady = Promise.race([ready, timeout]);

  if (isBuild) {
    ready.then(function () {
      setInterval(function () { push(); }, 60000);   // each upload is a commit
      document.addEventListener("visibilitychange", function () { if (document.visibilityState === "hidden") push(true); });
      window.addEventListener("pagehide", function () { push(true); });
    });
  }
})();
