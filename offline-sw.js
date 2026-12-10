// Offline mode service worker (registered by offline.js, only on build pages opened with ?offline).
// It answers the requests of ?offline pages from the folder the user picked, which offline.js keeps as
// a mirror of the repository (Build_xx/..., WebGLBundles*/..., the root scripts). Pages opened without
// ?offline are left alone: their requests go to the network as if this worker did not exist.
//   Build_xx/Build, StreamingAssets, TemplateData, bundles: local first, network if the file is missing.
//   Pages and root scripts (index.html, cloud.js, ...): network first, local when the network fails, so
//   updates show up at once and the game still starts without a connection.
//   /api/* (login, cloud saves) always goes to the network.
var DB = "hks-offline", STORE = "kv";
var LOCAL_FIRST = /^Build_\d\d\/(Build|StreamingAssets|TemplateData|bundles)\//;
var MIME = {
  js: "text/javascript", json: "application/json", html: "text/html; charset=utf-8", css: "text/css",
  wasm: "application/wasm", data: "application/octet-stream", bundle: "application/octet-stream",
  bin: "application/octet-stream", hash: "text/plain", xml: "text/xml", png: "image/png", ico: "image/x-icon",
  mp4: "video/mp4", webm: "video/webm"
};

self.addEventListener("install", function () { self.skipWaiting(); });
self.addEventListener("activate", function (e) { e.waitUntil(self.clients.claim()); });

function isOfflineUrl(u) { try { return new URL(u).searchParams.has("offline"); } catch (e) { return false; } }

// Whether each page (client id) is an offline page. A page's first request is answered here (and passed
// to the network if it is not); once known, an online page's requests are not intercepted at all.
var clientMode = new Map();

self.addEventListener("message", function (e) {
  if (e.data && e.data.type === "hks-offline" && e.source) clientMode.set(e.source.id, true);
  if (e.data && e.data.type === "hks-online" && e.source) clientMode.set(e.source.id, false);
  if (e.data && e.data.type === "hks-offline-reset") { rootHandle = null; dirCache.clear(); }
});

self.addEventListener("fetch", function (e) {
  var req = e.request;
  if (req.method !== "GET") return;
  var url = new URL(req.url);
  if (url.origin !== location.origin || url.pathname.indexOf("/api/") === 0) return;
  if (req.headers.get("X-HKS-Offline") === "download") return;   // offline.js filling the folder
  if (req.mode === "navigate") {
    if (!isOfflineUrl(req.url)) return;
    e.respondWith(serve(req, url));
    return;
  }
  var known = clientMode.get(e.clientId);
  if (known === false || !e.clientId) return;
  e.respondWith((known ? Promise.resolve(true) : self.clients.get(e.clientId).then(function (c) {
    var off = !!(c && isOfflineUrl(c.url));
    clientMode.set(e.clientId, off);
    return off;
  })).then(function (off) { return off ? serve(req, url) : fetch(req); }));
});

// ---------- the folder ----------
function idbGet(key) {
  return new Promise(function (resolve) {
    var open = indexedDB.open(DB, 1);
    open.onupgradeneeded = function () { open.result.createObjectStore(STORE); };
    open.onerror = function () { resolve(undefined); };
    open.onsuccess = function () {
      var db = open.result;
      try {
        var r = db.transaction(STORE).objectStore(STORE).get(key);
        r.onsuccess = function () { db.close(); resolve(r.result); };
        r.onerror = function () { db.close(); resolve(undefined); };
      } catch (err) { db.close(); resolve(undefined); }
    };
  });
}

var rootHandle = null, dirCache = new Map();
async function root() {
  if (rootHandle) return rootHandle;
  // offline.js stores "browser" when it uses the browser's private storage instead of a picked folder.
  var h = (await idbGet("storage")) === "browser" ? await navigator.storage.getDirectory() : await idbGet("root");
  if (!h) return null;
  if (h.queryPermission && (await h.queryPermission({ mode: "read" })) !== "granted") return null;
  rootHandle = h;
  return h;
}
async function dir(path) {   // "a/b" -> handle of folder a/b
  if (dirCache.has(path)) return dirCache.get(path);
  var r = await root();
  if (!r) return null;
  var h = r;
  if (path) {
    var slash = path.lastIndexOf("/");
    var parent = slash < 0 ? r : await dir(path.slice(0, slash));
    if (!parent) return null;
    h = await parent.getDirectoryHandle(path.slice(slash + 1));
  }
  dirCache.set(path, h);
  return h;
}
async function localFile(repoPath) {
  try {
    var slash = repoPath.lastIndexOf("/");
    var d = await dir(slash < 0 ? "" : repoPath.slice(0, slash));
    if (!d) return null;
    return await (await d.getFileHandle(repoPath.slice(slash + 1))).getFile();
  } catch (e) { return null; }
}

// Site path -> repository path: Build_xx/bundles/... lives in the build's bundle directory.
async function repoPath(sitePath) {
  var m = /^(Build_\d\d)\/bundles\/(.*)$/.exec(sitePath);
  if (!m) return sitePath;
  var dirs = (await idbGet("bundleDirs")) || {};
  return dirs[m[1]] ? dirs[m[1]] + "/" + m[2] : sitePath;
}

function fileResponse(file, path, req) {
  var ext = path.split(".").pop().toLowerCase();
  var headers = { "Content-Type": MIME[ext] || "application/octet-stream", "Accept-Ranges": "bytes",
    "Cache-Control": "no-store", "X-HKS-Offline": "local" };
  var range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.get("Range") || "");
  if (range && (range[1] || range[2])) {
    var size = file.size, start, end;
    if (range[1]) { start = +range[1]; end = range[2] ? Math.min(+range[2], size - 1) : size - 1; }
    else { start = Math.max(0, size - +range[2]); end = size - 1; }
    if (start >= size || start > end) {
      return new Response(null, { status: 416, headers: { "Content-Range": "bytes */" + size } });
    }
    headers["Content-Range"] = "bytes " + start + "-" + end + "/" + size;
    headers["Content-Length"] = String(end - start + 1);
    return new Response(file.slice(start, end + 1), { status: 206, headers: headers });
  }
  headers["Content-Length"] = String(file.size);
  return new Response(file, { status: 200, headers: headers });
}

async function serve(req, url) {
  var sitePath;
  try { sitePath = decodeURIComponent(url.pathname.slice(1)); } catch (e) { return fetch(req); }
  if (sitePath === "" || sitePath.endsWith("/")) sitePath += "index.html";
  var path = await repoPath(sitePath);
  if (LOCAL_FIRST.test(sitePath)) {
    var file = await localFile(path);
    return file ? fileResponse(file, path, req) : fetch(req);
  }
  try {
    return await fetch(req);
  } catch (err) {
    var f = await localFile(path);
    if (f) return fileResponse(f, path, req);
    throw err;
  }
}
