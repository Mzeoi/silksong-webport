// LOGIN button (top right) and cloud saves. Loaded by home.html and by the build pages, before the
// Unity loader. The Worker keeps one account and the saves in a private GitHub repository (worker.js, /api/*).
//
// The game keeps its save files in IndexedDB "/idbfs" (Emscripten IDBFS: store FILE_DATA, key = path,
// value = {timestamp, mode, contents}). Unity copies that database into memory when it starts and
// writes the memory copy back over it every few seconds, so cloud saves can only be merged in before
// Unity starts: the build pages wait for window.hksCloudReady before they load the game.
//   load: before the game starts, every save file that is newer in another build's folder (same site,
//         same IndexedDB, works without login) or in the cloud (when logged in) is written into this
//         build's folder. If this page then has files the cloud lacks, it uploads them at once.
//   push: the game's IndexedDB writes are watched; the local set is uploaded half a second after each
//         change (one upload at a time; slower past 300 uploads an hour), plus every 60 s if anything
//         changed and when the page is hidden. A file the game deletes is also deleted from the other
//         builds' folders.
// Conflicts: every upload names the cloud version it is based on (its blob sha). If another device
// uploaded since, the Worker refuses it (409); this page then reads the cloud copy, merges file by file
// (the newer timestamp wins; a file deleted here stays deleted unless the cloud copy is newer than what
// this page last saw) and uploads the merge. Newer files from another device reach this game only after
// a reload (Unity overwrites IndexedDB while it runs), so the page says so.
//
// Unity keeps the saves in /idbfs/<md5 of the page URL up to its last "/">, so every build URL (and
// every domain) has its own folder. The cloud copy stores paths as /idbfs/*/..., and each page maps
// "*" (and the other builds' folders) to its own folder: all builds and addresses share one set of
// saves. Only build pages sync; the home page only logs in.
(function () {
  var DB = "/idbfs", STORE = "FILE_DATA", DB_VERSION = 21;
  var isBuild = !!document.getElementById("unity-canvas");
  var user = null, lastSig = null, pushing = false, again = false;
  // The cloud version this page last read or wrote: its blob sha ("none" = no cloud file yet; null =
  // unknown) and its files. seen: the timestamp of each file this page's own IndexedDB held at the last
  // sync (cloud paths), to tell a file deleted here from one another device added.
  var baseSha = null, known = null, seen = null;
  // A change is uploaded BATCH_MS after the game's last write (one IDBFS sync writes several files).
  // Each upload is a commit: past HOURLY_CAP uploads in an hour (GitHub allows ~500 commits an hour per
  // token), uploads wait SLOW_MS apart.
  var BATCH_MS = 500, HOURLY_CAP = 300, SLOW_MS = 60000;
  var timer = null, pushTimes = [], selfWrite = false;
  // merged: this page holds the cloud saves, so its local set may replace them. late: the game started
  // before the pull finished; Unity will overwrite IndexedDB, so this page neither merges nor pushes.
  var merged = false, late = false;

  // ---------- save folder ----------
  // MD5 (RFC 1321) of a UTF-8 string, as hex: Unity names the save folder with it.
  function md5(str) {
    var bytes = new TextEncoder().encode(str), n = bytes.length;
    var words = new Uint32Array((((n + 8) >>> 6) + 1) * 16);
    for (var i = 0; i < n; i++) words[i >> 2] |= bytes[i] << ((i % 4) * 8);
    words[n >> 2] |= 0x80 << ((n % 4) * 8);
    words[words.length - 2] = n * 8;
    var S = [7, 12, 17, 22, 5, 9, 14, 20, 4, 11, 16, 23, 6, 10, 15, 21], K = [];
    for (i = 0; i < 64; i++) K[i] = Math.floor(Math.abs(Math.sin(i + 1)) * 4294967296) | 0;
    var a0 = 0x67452301, b0 = 0xefcdab89 | 0, c0 = 0x98badcfe | 0, d0 = 0x10325476;
    for (var off = 0; off < words.length; off += 16) {
      var a = a0, b = b0, c = c0, d = d0;
      for (i = 0; i < 64; i++) {
        var f, g, r = i >> 4;
        if (r === 0) { f = (b & c) | (~b & d); g = i; }
        else if (r === 1) { f = (d & b) | (~d & c); g = (5 * i + 1) % 16; }
        else if (r === 2) { f = b ^ c ^ d; g = (3 * i + 5) % 16; }
        else { f = c ^ (b | ~d); g = (7 * i) % 16; }
        var t = d; d = c; c = b;
        var x = (a + f + K[i] + words[off + g]) | 0, sh = S[r * 4 + (i % 4)];
        b = (b + ((x << sh) | (x >>> (32 - sh)))) | 0;
        a = t;
      }
      a0 = (a0 + a) | 0; b0 = (b0 + b) | 0; c0 = (c0 + c) | 0; d0 = (d0 + d) | 0;
    }
    var hex = "";
    [a0, b0, c0, d0].forEach(function (v) {
      for (var j = 0; j < 4; j++) hex += ((v >>> (j * 8)) & 255).toString(16).padStart(2, "0");
    });
    return hex;
  }
  var pageUrl = location.href.split("#")[0].split("?")[0];
  var HOME = "/idbfs/" + md5(pageUrl.slice(0, pageUrl.lastIndexOf("/")));
  var FOLDER = /^\/idbfs\/(\*|[0-9a-f]{32})(?=\/|$)/;
  function mine(k) { return k === HOME || k.lastIndexOf(HOME + "/", 0) === 0; }
  function toCloud(k) { return k.replace(FOLDER, "/idbfs/*"); }
  function toLocal(k) { return k.replace(FOLDER, HOME); }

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
        selfWrite = true;   // not a game write: do not schedule an upload
        try { Object.keys(entries).forEach(function (k) { store.put(entries[k], k); }); }
        finally { selfWrite = false; }
        tx.oncomplete = function () { db.close(); resolve(); };
        tx.onerror = function () { db.close(); reject(tx.error); };
      });
    });
  }

  function deleteLocal(keys) {
    if (!keys.length) return Promise.resolve();
    return openDb().then(function (db) {
      return new Promise(function (resolve, reject) {
        var tx = db.transaction(STORE, "readwrite"), store = tx.objectStore(STORE);
        selfWrite = true;
        try { keys.forEach(function (k) { store.delete(k); }); }
        finally { selfWrite = false; }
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
        if (!r.ok) {
          var e = new Error(data.error || ("HTTP " + r.status));
          e.status = r.status;
          throw e;
        }
        if (data && typeof data === "object") data._sha = r.headers.get("X-Save-Sha");
        return data;
      });
    });
  }

  // The cloud copy: {files: {cloudPath: {t, m, d}} with one entry per path (newest of old hashed
  // folders), sha}.
  function getCloud() {
    return api("saves").then(function (data) {
      var files = {}, raw = data.files || {};
      Object.keys(raw).forEach(function (k) {
        if (!FOLDER.test(k)) return;
        var ck = toCloud(k);
        if (!files[ck] || raw[k].t > files[ck].t) files[ck] = raw[k];
      });
      return { files: files, sha: data._sha || null, updated: Number(data.updated) || 0 };
    });
  }
  function timesOf(files) {
    var t = {};
    Object.keys(files).forEach(function (k) { t[k] = files[k].t; });
    return t;
  }
  // Merges this page's files with the cloud's, file by file. Returns the merged set and the paths where
  // the cloud copy is newer than this page's (this game does not have them until a reload).
  function merge(local, cloud) {
    var out = {}, newer = [];
    Object.keys(local).forEach(function (k) { out[k] = local[k]; });
    Object.keys(cloud).forEach(function (k) {
      var c = cloud[k], l = local[k];
      if (l) {
        if (c.t > l.t) { out[k] = c; newer.push(k); }
        return;
      }
      // Missing here: deleted on this page if this page had it and the cloud copy is no newer.
      if (seen && seen[k] != null && c.t <= seen[k]) return;
      out[k] = c;
      newer.push(k);
    });
    return { files: out, newer: newer };
  }

  // Before the game starts: brings in the newest copy of every save file from the other builds' folders
  // in this browser (same site, same IndexedDB) and, when logged in, from the cloud. A file is replaced
  // only by a newer one. Resolves {n: files written, from: {build, cloud}, ahead: this page has saves the
  // cloud lacks, cloudError}.
  function pull(withCloud) {
    var cloudError = null;
    var cloudP = withCloud ? getCloud().catch(function (e) { cloudError = e; return null; }) : Promise.resolve(null);
    return Promise.all([cloudP, readLocal()]).then(function (res) {
      var cl = res[0], local = res[1], best = {}, changed = {}, from = { build: 0, cloud: 0 };
      if (cl) { baseSha = cl.sha; known = cl.files; }
      // Other builds' folders: a file the cloud does not have and that is older than the cloud's last
      // update was deleted elsewhere (any build that loaded after it was written would have uploaded it).
      Object.keys(local).forEach(function (k) {
        if (mine(k) || !FOLDER.test(k)) return;
        var ck = toCloud(k), f = local[k], t = time(f.timestamp);
        if (cl && !cl.files[ck] && ck !== "/idbfs/*" && t <= cl.updated) return;
        if (!best[ck] || t > best[ck].t) best[ck] = { t: t, m: f.mode, contents: f.contents, from: "build" };
      });
      if (cl) Object.keys(cl.files).forEach(function (ck) {
        var f = cl.files[ck];
        if (!best[ck] || f.t > best[ck].t) best[ck] = { t: f.t, m: f.m, d: f.d, from: "cloud" };
      });
      Object.keys(best).forEach(function (ck) {
        var k = toLocal(ck), b = best[ck];
        if (local[k] && time(local[k].timestamp) >= b.t) return;
        var entry = { timestamp: new Date(b.t), mode: b.m };
        if (b.contents) entry.contents = b.contents;
        else if (b.d != null) entry.contents = fromB64(b.d);
        changed[k] = entry;
        from[b.from]++;
      });
      var n = Object.keys(changed).length;
      // Too late to merge: the running game will not see these files. Forget the version so that every
      // upload from this page merges with the cloud copy instead of replacing it.
      if (late) { baseSha = null; known = null; seen = null; throw new Error("saves arrived after the game started; reload to load them"); }
      // This page's set after the merge: what it has "seen" (to tell its deletions from new files), and
      // whether the cloud lacks any of it.
      var after = {};
      Object.keys(local).forEach(function (k) { if (mine(k)) after[k] = local[k]; });
      Object.keys(changed).forEach(function (k) { after[k] = changed[k]; });
      seen = {};
      Object.keys(after).forEach(function (k) { seen[toCloud(k)] = time(after[k].timestamp); });
      var ahead = !known || Object.keys(after).some(function (k) {
        var c = known[toCloud(k)];
        return !c || time(after[k].timestamp) > c.t;
      });
      return (n ? writeLocal(changed) : Promise.resolve()).then(function () {
        merged = true;
        var r = { n: n, from: from, ahead: ahead && !!withCloud, cloudError: cloudError };
        // Nothing here the cloud lacks: remember the signature so the same set is not uploaded again.
        if (ahead || !cl) return r;
        return readLocal().then(function (all) {
          var mineOnly = {};
          Object.keys(all).forEach(function (k) { if (mine(k)) mineOnly[k] = all[k]; });
          lastSig = signature(mineOnly);
          return r;
        });
      });
    });
  }

  function upload(files, sha, beacon) {
    // Sent base64-encoded: GitHub stores it that way, so the Worker passes it on without work.
    var body = toB64(new TextEncoder().encode(JSON.stringify({ updated: Date.now(), files: files })));
    return api("saves", {
      method: "PUT",
      headers: { "Content-Type": "text/plain", "X-Base-Sha": sha || "unknown" },
      body: body,
      keepalive: !!beacon && body.length < 60000,
    });
  }

  // Settles when the upload in progress (if any) has finished.
  var inflight = Promise.resolve();

  // Uploads now and settles when the cloud has this page's saves (or the upload failed). The build
  // switcher waits for it before it leaves the page.
  window.hksCloudFlush = function () {
    clearTimeout(timer);
    timer = null;
    return inflight.then(function () { return push(); }).then(function () { return inflight; });
  };

  function push(beacon) {
    // An upload is running: it is still the one to wait for; the change goes out right after it.
    if (pushing) { again = true; return inflight; }
    inflight = pushImpl(beacon);
    return inflight;
  }

  function pushImpl(beacon) {
    // Before the start-up pull has finished, a page whose game is not running has nothing new to upload.
    if (!user || (!merged && !late)) return Promise.resolve();
    if (pushing) { again = true; return Promise.resolve(); }
    pushing = true;
    again = false;
    clearTimeout(timer);
    timer = null;
    pushTimes.push(Date.now());
    var newer = [];
    return readLocal().then(function (all) {
      var local = {};
      Object.keys(all).forEach(function (k) { if (mine(k)) local[k] = all[k]; });
      if (!local[HOME]) return;   // the game has not created its folder yet: nothing to upload
      // Files the game deleted here: delete them from the other builds' folders too (unless newer
      // there), or the next build to load would bring them back.
      if (seen) {
        var stale = Object.keys(all).filter(function (k) {
          if (mine(k) || !FOLDER.test(k)) return false;
          var ck = toCloud(k);
          return ck !== "/idbfs/*" && seen[ck] != null && !local[toLocal(ck)] && time(all[k].timestamp) <= seen[ck];
        });
        if (stale.length) deleteLocal(stale).catch(function (e) { console.warn("[cloud]", e); });
      }
      var sig = signature(local);
      if (sig === lastSig) return;
      var files = {};
      Object.keys(local).forEach(function (k) {
        var f = local[k];
        var ck = toCloud(k);
        files[ck] = { t: time(f.timestamp), m: f.mode };
        if (f.contents) files[ck].d = toB64(f.contents);
      });
      status("Syncing…");
      // Upload against the version this page knows; when another device got there first (409), merge
      // with the current cloud copy and try again.
      function attempt(n, set, sha) {
        return upload(set, sha, beacon).then(function (res) {
          baseSha = res.sha || null;
          known = set;
          seen = timesOf(files);
          lastSig = sig;
        }, function (e) {
          if (e.status !== 409 || n >= 3) throw e;
          return getCloud().then(function (cloud) {
            var m = merge(files, cloud.files);
            newer = m.newer;
            return attempt(n + 1, m.files, cloud.sha);
          });
        });
      }
      // Files only the cloud has (from another device, not in this running game) are kept: merge with
      // the version this page knows, or read it first when it knows none.
      var first;
      if (baseSha == null || known == null) {
        first = getCloud().then(function (cloud) { var m = merge(files, cloud.files); newer = m.newer; return attempt(1, m.files, cloud.sha); });
      } else {
        var m0 = merge(files, known);
        newer = m0.newer;
        first = attempt(1, m0.files, baseSha);
      }
      return first.then(function () {
        var at = new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
        status(newer.length
          ? "Saved " + at + " - newer save from another device, reload to load it"
          : "Saved to cloud " + at);
      });
    }).catch(function (e) {
      status("Cloud save failed: " + e.message);
      console.warn("[cloud]", e);
    }).then(function () {
      pushing = false;
      if (again) schedule();
    });
  }

  // Upload right after a change (one upload at a time; a change during an upload goes out right after).
  function schedule() {
    if (!user) return;
    clearTimeout(timer);
    var now = Date.now();
    pushTimes = pushTimes.filter(function (t) { return now - t < 3600000; });
    var wait = BATCH_MS;
    if (pushTimes.length >= HOURLY_CAP) wait = Math.max(wait, pushTimes[pushTimes.length - 1] + SLOW_MS - now);
    timer = setTimeout(function () { timer = null; push(); }, wait);
  }

  // Watch the game's writes to its IndexedDB save store (Emscripten IDBFS writes only changed files).
  if (isBuild && window.IDBObjectStore) {
    ["put", "add", "delete", "clear"].forEach(function (name) {
      var orig = IDBObjectStore.prototype[name];
      if (!orig) return;
      IDBObjectStore.prototype[name] = function (value, key) {
        try {
          if (!selfWrite && this.name === STORE && this.transaction.db.name === DB) {
            var k = name === "delete" ? value : key;
            if (name === "clear" || typeof k !== "string" || mine(k)) schedule();
          }
        } catch (e) { /* never break the game's own write */ }
        return orig.apply(this, arguments);
      };
    });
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
      user = null; lastSig = null; merged = false; baseSha = null; known = null; seen = null; status(""); render();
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
      status("Logged in");   // the home page has no game folder: saves sync on the build pages
    }).catch(function (e2) { err.textContent = e2.message; });
  });

  function mount() { document.body.appendChild(box); }
  if (document.body) mount(); else document.addEventListener("DOMContentLoaded", mount);

  // ---------- start ----------
  // Resolves when the game may start: saves merged (other builds' folders, and the cloud when logged
  // in), or the server did not answer in time.
  var ready = api("me").then(function (data) {
    box.hidden = false;                       // the API exists (Worker); a plain file server has none
    user = data.user;
    render();
  }, function (e) { console.warn("[cloud]", e); }).then(function () {
    if (!isBuild) return;
    if (user) status("Syncing…");
    return pull(!!user).then(function (r) {
      var parts = [];
      if (r.from.cloud) parts.push(r.from.cloud + " from cloud");
      if (r.from.build) parts.push(r.from.build + " from another build");
      if (r.cloudError) { status("Cloud sync failed" + (parts.length ? " · loaded " + parts.join(", ") : "")); console.warn("[cloud]", r.cloudError); }
      else if (r.ahead) { status("Uploading this device's newer saves…"); schedule(); }
      else if (parts.length) status("Loaded " + parts.join(", "));
      else if (user) status("Cloud saves up to date");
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
