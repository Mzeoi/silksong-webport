// Offline mode: open a build page with ?offline (e.g. /Build_03/?offline). Everything else works as
// usual (cloud saves, HUD, build switcher); only the files come from a folder on this computer.
//   1. The user picks a folder (File System Access API; Chrome / Edge). It is remembered, so later visits
//      only need a click when the browser asks for the permission again.
//   2. The folder is brought up to date with the build the site serves: every file of Build_xx/, its
//      bundle directory and the shared root scripts is downloaded once; later visits download only what
//      changed (compared by git blob sha, from /api/offline-tree) and delete files no longer used.
//      The folder mirrors the repository: Build_03/..., WebGLBundles_LowSpec/..., cloud.js, ...
//   3. offline-sw.js (a service worker) then answers this page's requests from the folder, and the game
//      starts. Unity's own IndexedDB file cache is turned off: the files are already on disk.
// Without a connection the update step is skipped and the folder's files are used as they are.
// Browsers without a folder picker use the browser's private storage instead (also forced by
// ?offline=browser).
(function () {
  var q = new URLSearchParams(location.search);
  if (!q.has("offline") || !document.getElementById("unity-canvas")) return;

  var ROOT_FILES = ["cloud.js", "hud.js", "switcher.js", "offline.js", "builds.json"];
  var MANIFEST = ".hks-offline.json";
  var DB = "hks-offline", STORE = "kv";
  var CONCURRENCY = 6;
  var siteRoot = new URL("../", location.href);
  var build = new URL(".", location.href).pathname.split("/").filter(Boolean).pop();
  var useBrowserStorage = q.get("offline") === "browser" || !window.showDirectoryPicker;

  // The game waits for window.hksCloudReady (cloud.js) before it loads: wait for the folder too.
  var resolveReady;
  var ready = new Promise(function (r) { resolveReady = r; });
  window.hksCloudReady = Promise.all([window.hksCloudReady, ready]);
  // Called by the build page with Unity's config before the loader starts.
  window.hksOfflineConfig = function (config) {
    config.cacheControl = function () { return "no-store"; };
    return config;
  };

  // ---------- panel ----------
  var css = document.createElement("style");
  css.textContent =
    "#hks-offline{position:fixed;left:50%;top:50%;transform:translate(-50%,-50%);z-index:2147483646;" +
    "width:min(440px,90vw);padding:18px 20px;border-radius:12px;background:rgba(20,20,24,.92);color:#eee;" +
    "font:13px/1.45 -apple-system,system-ui,sans-serif;box-shadow:0 8px 30px rgba(0,0,0,.5)}" +
    "#hks-offline h3{margin:0 0 6px;font-size:15px}" +
    "#hks-offline .msg{white-space:pre-line;color:#ccc}" +
    "#hks-offline .bar{height:6px;margin:12px 0 4px;border-radius:3px;background:#333;overflow:hidden;display:none}" +
    "#hks-offline .bar div{height:100%;width:0;background:#6ab0ff}" +
    "#hks-offline .btns{display:flex;gap:8px;margin-top:12px;flex-wrap:wrap}" +
    "#hks-offline button{all:unset;cursor:pointer;padding:7px 12px;border-radius:7px;background:#2f6fd0;color:#fff}" +
    "#hks-offline button.alt{background:#444}";
  document.head.appendChild(css);
  var panel = document.createElement("div");
  panel.id = "hks-offline";
  panel.innerHTML = '<h3>Offline mode</h3><div class="msg"></div><div class="bar"><div></div></div><div class="btns"></div>';
  var msgEl = panel.querySelector(".msg"), barEl = panel.querySelector(".bar"),
    fillEl = panel.querySelector(".bar div"), btnsEl = panel.querySelector(".btns");
  function attach() { if (!panel.parentNode) document.body.appendChild(panel); }
  if (document.body) attach(); else document.addEventListener("DOMContentLoaded", attach);

  function say(text) { msgEl.textContent = text; }
  function progress(frac) {
    barEl.style.display = frac === null ? "none" : "block";
    if (frac !== null) fillEl.style.width = (100 * Math.min(1, frac)).toFixed(1) + "%";
  }
  // Shows buttons [{text, alt}] and resolves with the index of the one clicked.
  function ask(text, buttons) {
    say(text);
    btnsEl.innerHTML = "";
    return new Promise(function (resolve) {
      buttons.forEach(function (b, i) {
        var el = document.createElement("button");
        el.textContent = b.text;
        if (b.alt) el.className = "alt";
        el.onclick = function () { btnsEl.innerHTML = ""; resolve(i); };
        btnsEl.appendChild(el);
      });
    });
  }
  function mb(n) { return n >= 1e9 ? (n / 1e9).toFixed(2) + " GB" : (n / 1e6).toFixed(0) + " MB"; }

  // ---------- stored folder handle ----------
  function idb(mode, fn) {
    return new Promise(function (resolve, reject) {
      var open = indexedDB.open(DB, 1);
      open.onupgradeneeded = function () { open.result.createObjectStore(STORE); };
      open.onerror = function () { reject(open.error); };
      open.onsuccess = function () {
        var db = open.result, tx = db.transaction(STORE, mode), r = fn(tx.objectStore(STORE));
        tx.oncomplete = function () { db.close(); resolve(r && r.result); };
        tx.onerror = function () { db.close(); reject(tx.error); };
      };
    });
  }
  function idbGet(key) { return idb("readonly", function (s) { return s.get(key); }); }
  function idbSet(key, value) { return idb("readwrite", function (s) { s.put(value, key); }); }

  async function pickFolder() {
    var h = await window.showDirectoryPicker({ id: "hks-offline", mode: "readwrite" });
    await idbSet("root", h);
    return h;
  }
  // The folder, with read/write permission. Asks for a click when the browser needs a user gesture.
  async function folder() {
    if (useBrowserStorage) {
      if (navigator.storage.persist) navigator.storage.persist().catch(function () {});
      return navigator.storage.getDirectory();
    }
    var h = await idbGet("root").catch(function () { return null; });
    while (true) {
      if (!h) {
        var c = await ask("Choose a folder for the game files (about 2 GB per build). " +
          "They are downloaded once; afterwards the game loads from this folder.",
          [{ text: "Choose folder" }, { text: "Play online", alt: true }]);
        if (c === 1) return null;
        try { h = await pickFolder(); } catch (e) { continue; }
      }
      if ((await h.queryPermission({ mode: "readwrite" })) === "granted") return h;
      var k = await ask("Allow access to the game folder \"" + h.name + "\".",
        [{ text: "Continue" }, { text: "Choose another folder", alt: true }, { text: "Play online", alt: true }]);
      if (k === 2) return null;
      if (k === 1) { h = null; continue; }
      try { if ((await h.requestPermission({ mode: "readwrite" })) === "granted") return h; } catch (e) {}
    }
  }

  // ---------- files ----------
  async function dirAt(root, path, create) {   // "a/b" -> folder handle
    var h = root;
    if (!path) return h;
    var parts = path.split("/");
    for (var i = 0; i < parts.length; i++) h = await h.getDirectoryHandle(parts[i], { create: !!create });
    return h;
  }
  function split(path) {
    var i = path.lastIndexOf("/");
    return i < 0 ? ["", path] : [path.slice(0, i), path.slice(i + 1)];
  }
  async function fileSize(root, path) {
    try {
      var p = split(path);
      return (await (await (await dirAt(root, p[0])).getFileHandle(p[1])).getFile()).size;
    } catch (e) { return -1; }
  }
  async function readManifest(root) {
    try {
      var f = await (await root.getFileHandle(MANIFEST)).getFile();
      var m = JSON.parse(await f.text());
      return m && m.files ? m : { files: {} };
    } catch (e) { return { files: {} }; }
  }
  async function writeManifest(root, m) {
    var w = await (await root.getFileHandle(MANIFEST, { create: true })).createWritable();
    await w.write(JSON.stringify(m));
    await w.close();
  }
  async function remove(root, path) {
    try { var p = split(path); await (await dirAt(root, p[0])).removeEntry(p[1]); } catch (e) {}
  }
  function encodePath(p) { return p.split("/").map(encodeURIComponent).join("/"); }

  // The files this build needs: [{path, sha, size}] (repository paths), plus the directories they cover.
  async function wanted() {
    var parts = await Promise.all(["build", "bundles", "root"].map(function (part) {
      return fetch(new URL("api/offline-tree?build=" + build + "&part=" + part, siteRoot), { cache: "no-store" })
        .then(function (r) {
          if (!r.ok) throw new Error("file list: HTTP " + r.status);
          return r.json().then(function (j) {
            if (j.truncated) throw new Error("file list truncated");
            return { part: part, dir: r.headers.get("X-Repo-Dir") || "", tree: j.tree || [] };
          });
        });
    }));
    var files = [], dirs = [], bundleDir = null;
    parts.forEach(function (p) {
      if (p.part === "bundles") bundleDir = p.dir;
      if (p.part !== "root") dirs.push(p.dir + "/");
      p.tree.forEach(function (e) {
        if (e.type !== "blob" || e.mode === "120000") return;   // folders and symlinks (Build_xx/bundles)
        if (p.part === "root" && ROOT_FILES.indexOf(e.path) < 0) return;
        files.push({ path: p.dir ? p.dir + "/" + e.path : e.path, sha: e.sha, size: e.size });
      });
    });
    return { files: files, dirs: dirs, bundleDir: bundleDir };
  }

  async function download(root, f) {
    for (var attempt = 1; ; attempt++) {
      try {
        var r = await fetch(new URL(encodePath(f.path), siteRoot), { cache: "no-store", headers: { "X-HKS-Offline": "download" } });
        if (!r.ok || !r.body) throw new Error("HTTP " + r.status);
        var p = split(f.path);
        var w = await (await (await dirAt(root, p[0], true)).getFileHandle(p[1], { create: true })).createWritable();
        var reader = r.body.getReader(), got = 0;
        try {
          while (true) {
            var part = await reader.read();
            if (part.done) break;
            await w.write(part.value);
            got += part.value.length;
            f.onBytes(part.value.length);
          }
        } catch (e) { f.onBytes(-got); await w.abort().catch(function () {}); throw e; }
        if (got !== f.size) { f.onBytes(-got); await w.abort().catch(function () {}); throw new Error("size " + got + " != " + f.size); }
        await w.close();
        return;
      } catch (e) {
        if (attempt >= 4) throw new Error(f.path + ": " + e.message);
        await new Promise(function (r) { setTimeout(r, 1000 * attempt); });
      }
    }
  }

  async function sync(root) {
    var manifest = await readManifest(root);
    say("Checking the game files…");
    var list;
    try { list = await wanted(); }
    catch (e) {
      var have = Object.keys(manifest.files).some(function (p) { return p.indexOf(build + "/") === 0; });
      if (have) return "Could not reach the server (" + e.message + "): using the files in the folder.";
      throw e;
    }
    var dirs = (await idbGet("bundleDirs").catch(function () { return null; })) || {};
    dirs[build] = list.bundleDir;
    await idbSet("bundleDirs", dirs);

    // What is missing or changed (sha differs from the manifest, or the file is gone or truncated).
    var todo = [], i = 0;
    async function check() {
      while (i < list.files.length) {
        var f = list.files[i++], m = manifest.files[f.path];
        if (!m || m.sha !== f.sha || (await fileSize(root, f.path)) !== f.size) todo.push(f);
      }
    }
    await Promise.all([check(), check(), check(), check(), check(), check(), check(), check()]);

    // Files of the covered directories that the build no longer uses (old bundles after an update).
    var keep = {};
    list.files.forEach(function (f) { keep[f.path] = 1; });
    var stale = Object.keys(manifest.files).filter(function (p) {
      return !keep[p] && (ROOT_FILES.indexOf(p) >= 0 || list.dirs.some(function (d) { return p.indexOf(d) === 0; }));
    });
    for (var s = 0; s < stale.length; s++) { await remove(root, stale[s]); delete manifest.files[stale[s]]; }
    if (stale.length) await writeManifest(root, manifest);
    if (!todo.length) return null;

    var total = todo.reduce(function (a, f) { return a + f.size; }, 0), done = 0, count = 0;
    var started = Date.now(), lastSave = Date.now(), failed = null;
    function show() {
      var secs = (Date.now() - started) / 1000, rate = secs > 1 ? done / secs : 0;
      say("Downloading " + (count) + " / " + todo.length + " files\n" + mb(done) + " / " + mb(total) +
        (rate ? "  ·  " + (rate / 1e6).toFixed(1) + " MB/s" : "") +
        "\nKeep this tab open. Next time only changed files are downloaded.");
      progress(total ? done / total : 1);
    }
    var tick = setInterval(show, 500);
    show();
    var next = 0;
    async function worker() {
      while (next < todo.length && !failed) {
        var f = todo[next++];
        f.onBytes = function (n) { done += n; };
        try { await download(root, f); }
        catch (e) { failed = e; return; }
        manifest.files[f.path] = { sha: f.sha, size: f.size };
        count++;
        if (Date.now() - lastSave > 5000) { lastSave = Date.now(); await writeManifest(root, manifest).catch(function () {}); }
      }
    }
    var workers = [];
    for (var w = 0; w < CONCURRENCY; w++) workers.push(worker());
    await Promise.all(workers);
    clearInterval(tick);
    await writeManifest(root, manifest);
    progress(null);
    if (failed) throw failed;
    return null;
  }

  async function startWorker() {
    if (!navigator.serviceWorker) throw new Error("this browser has no service workers");
    var reg = await navigator.serviceWorker.register(new URL("offline-sw.js", siteRoot).href, { scope: siteRoot.pathname });
    await navigator.serviceWorker.ready;
    if (!navigator.serviceWorker.controller) {
      await new Promise(function (resolve) {
        navigator.serviceWorker.addEventListener("controllerchange", resolve, { once: true });
        setTimeout(resolve, 5000);
      });
    }
    if (!navigator.serviceWorker.controller) throw new Error("the service worker did not take control of the page");
    // A newly picked folder replaces the one the worker may have open.
    navigator.serviceWorker.controller.postMessage({ type: "hks-offline-reset" });
    navigator.serviceWorker.controller.postMessage({ type: "hks-offline" });
    return reg;
  }

  // Loads from the network after all (a worker left from an earlier visit must not answer this page).
  function playOnline() {
    window.hksOfflineConfig = function (c) { return c; };
    var sw = navigator.serviceWorker && navigator.serviceWorker.controller;
    if (sw) sw.postMessage({ type: "hks-online" });
  }

  async function run() {
    while (true) {
      try {
        var root = await folder();
        if (!root) { playOnline(); break; }
        var note = await sync(root);
        await idbSet("storage", useBrowserStorage ? "browser" : "folder");
        await startWorker();
        if (note) { say(note); await new Promise(function (r) { setTimeout(r, 3000); }); }
        break;
      } catch (e) {
        console.error("[offline]", e);
        progress(null);
        var c = await ask("Offline mode failed: " + (e && e.message || e),
          [{ text: "Retry" }, { text: "Choose another folder", alt: true }, { text: "Play online", alt: true }]);
        if (c === 1) {
          if (useBrowserStorage) useBrowserStorage = !window.showDirectoryPicker;
          else await idbSet("root", null).catch(function () {});
          continue;
        }
        if (c === 2) { playOnline(); break; }
      }
    }
    if (panel.parentNode) panel.parentNode.removeChild(panel);
    resolveReady();
  }
  run();
})();
