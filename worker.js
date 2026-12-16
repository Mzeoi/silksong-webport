const REPO = "Mzeoi/silksong-webport";
const BRANCH = "main";
const REPO_API = `https://api.github.com/repos/${REPO}`;
// Edge cache (caches.default, per Cloudflare data center) for files read from the repository.
// Bundles are content-addressed (<hash>_assets_all_<hash>.bundle): cached by path, they survive pushes.
// Every other file is cached under the commit it was read at, so a push shows up within SHA_TTL_MS.
const EDGE_TTL = 30 * 24 * 3600;
const SHA_TTL_MS = 60 * 1000;

const MIME = {
  html: "text/html; charset=utf-8", htm: "text/html; charset=utf-8",
  js: "application/javascript; charset=utf-8", mjs: "application/javascript; charset=utf-8",
  css: "text/css; charset=utf-8", json: "application/json; charset=utf-8",
  wasm: "application/wasm", data: "application/octet-stream", bundle: "application/octet-stream",
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif",
  svg: "image/svg+xml", ico: "image/x-icon", webp: "image/webp",
  woff: "font/woff", woff2: "font/woff2", ttf: "font/ttf", otf: "font/otf",
  txt: "text/plain; charset=utf-8", xml: "application/xml",
  mp3: "audio/mpeg", ogg: "audio/ogg", wav: "audio/wav",
  mp4: "video/mp4", webm: "video/webm", zip: "application/zip", pdf: "application/pdf",
  epk: "application/octet-stream", dat: "application/octet-stream", bin: "application/octet-stream",
  map: "application/json; charset=utf-8"
};

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, ch => ({
    "&":"&amp;", "<":"&lt;", ">":"&gt;", '"':"&quot;", "'":"&#39;"
  }[ch]));
}
function sanitizePath(path) {
  const parts = path.split("/");
  if (parts.some(part => part === "." || part === ".." || part.includes("\\") || part.includes("\0"))) return null;
  return parts.filter(Boolean).join("/");
}
function encodePath(path) {
  return path.split("/").map(encodeURIComponent).join("/");
}
function contentType(path) {
  let p = path;
  if (p.endsWith(".gz") || p.endsWith(".br")) p = p.slice(0, -3);
  const ext = p.includes(".") ? p.split(".").pop().toLowerCase() : "";
  return MIME[ext] || "application/octet-stream";
}
// The repository is private: everything is read through the GitHub API with the Worker's token
// (GH_SECRET / GITHUB_TOKEN needs "Contents: read" on REPO as well as on SAVE_REPO).
let shaMemo = { sha: null, time: 0 };
async function mainSha(env) {
  if (shaMemo.sha && Date.now() - shaMemo.time < SHA_TTL_MS) return shaMemo.sha;
  try {
    const r = await fetch(`${REPO_API}/commits/${BRANCH}`, { headers: ghHeaders(env, "application/vnd.github.sha") });
    const sha = r.ok ? (await r.text()).trim() : "";
    if (/^[0-9a-f]{40}$/.test(sha)) { shaMemo = { sha, time: Date.now() }; return sha; }
  } catch (e) {}
  return shaMemo.sha || BRANCH;
}
// The raw and the JSON form of a file share one GitHub URL, and Cloudflare's subrequest cache ignores
// Vary: Accept. Without no-store and a distinct URL per form, a JSON (base64) answer cached for one
// could be returned for the other, and then kept for 30 days in the edge cache as the file itself.
function githubContents(env, ref, path, accept) {
  const form = accept === "application/vnd.github.raw" ? "&form=raw" : "&form=json";
  return fetch(`${REPO_API}/contents/${encodePath(path)}?ref=${encodeURIComponent(ref)}${form}`,
    { headers: ghHeaders(env, accept), cache: "no-store" });
}
// A repository file as { response, hit }: from the edge cache, or read at the current commit and stored.
async function repoFile(env, ctx, origin, path) {
  const sha = await mainSha(env);
  // "b2": entries under "b" may hold a base64 JSON body instead of the bundle (see githubContents).
  const version = path.endsWith(".bundle") ? "b2" : sha;
  const key = new Request(`${origin}/__edge/${version}/${encodePath(path)}`);
  const cache = caches.default;
  const cached = await cache.match(key);
  if (cached) return { response: cached, hit: true };
  const upstream = await githubContents(env, sha, path, "application/vnd.github.raw");
  if (!upstream.ok) return { response: upstream, hit: false };
  // Never store or serve anything but the raw bytes.
  const type = upstream.headers.get("Content-Type") || "";
  if (!type.includes("vnd.github.raw")) {
    console.log("Not a raw answer for", path, type);
    return { response: new Response("GitHub answered " + type, { status: 502 }), hit: false };
  }
  const headers = new Headers({ "Cache-Control": "public, max-age=" + EDGE_TTL });
  for (const name of ["ETag", "Last-Modified", "Content-Length"]) {
    const value = upstream.headers.get(name);
    if (value && !(name === "Content-Length" && upstream.headers.get("Content-Encoding"))) headers.set(name, value);
  }
  const response = new Response(upstream.body, { status: 200, headers });
  ctx.waitUntil(cache.put(key, response.clone()).catch(() => {}));
  return { response, hit: false };
}
async function directoryListing(env, path) {
  const response = await githubContents(env, await mainSha(env), path, "application/vnd.github+json");
  if (!response.ok) return null;
  const data = await response.json();
  if (!Array.isArray(data)) return null;
  const entries = data.map(item => {
    const href = "/" + encodePath(item.path) + (item.type === "dir" ? "/" : "");
    const label = escapeHtml(item.name);
    return `<li>${item.type === "dir" ? "[DIR]" : "[FILE]"} <a href="${href}">${label}</a></li>`;
  }).join("\n");
  const parentPath = path.split("/").slice(0, -1).join("/");
  const parent = path ? `<li>[DIR] <a href="/${encodePath(parentPath)}">…/</a></li>` : "";
  return new Response(`<!doctype html><html><head><meta charset="utf-8"><title>/${escapeHtml(path)}</title></head><body><h1>/${escapeHtml(path)}</h1><ul>${parent}${entries}</ul></body></html>`, {
    headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-cache" }
  });
}
// The home page is home.html from the repository: it reads builds.json itself.
async function homePage(env, ctx, origin) {
  const { response: resp, hit } = await repoFile(env, ctx, origin, "home.html");
  if (!resp.ok) return new Response("Unable to load home.html (GitHub " + resp.status + ")", { status: 502 });
  return new Response(resp.body, { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-cache", "X-Edge-Cache": hit ? "hit" : "miss" } });
}

// Response headers for content proxied from raw.githubusercontent.com. The upstream headers are not
// copied: GitHub sends "Content-Security-Policy: default-src 'none'; sandbox" (and X-Frame-Options:
// deny), which would stop the build pages from running the Unity loader at all.
function proxyHeaders(upstream, type, path, hit) {
  const headers = new Headers();
  headers.set("Content-Type", type);
  // Bundles never change under the same name; everything else is revalidated (ETag) on each load.
  headers.set("Cache-Control", path.endsWith(".bundle") ? "public, max-age=" + EDGE_TTL + ", immutable" : "no-cache");
  headers.set("X-Edge-Cache", hit ? "hit" : "miss");
  headers.set("Access-Control-Allow-Origin", "*");
  for (const name of ["ETag", "Last-Modified"]) {
    const value = upstream.headers.get(name);
    if (value) headers.set(name, value);
  }
  // fetch() decodes gzip/br from upstream, so its Content-Length only matches an unencoded body.
  const length = upstream.headers.get("Content-Length");
  if (length && !upstream.headers.get("Content-Encoding")) headers.set("Content-Length", length);
  return headers;
}

// True when the browser's If-None-Match names the response's ETag: it already has these bytes.
function notModified(request, headers) {
  const etag = headers.get("ETag"), inm = request.headers.get("If-None-Match");
  if (!etag || !inm) return false;
  const bare = t => t.trim().replace(/^W\//, "");
  return inm.trim() === "*" || inm.split(",").some(t => bare(t) === bare(etag));
}
// A 304 answer: the cache headers only, no body. The unread upstream body is cancelled.
function notModifiedResponse(upstream, headers) {
  if (upstream.body) upstream.body.cancel().catch(() => {});
  headers.delete("Content-Length");
  headers.delete("Content-Encoding");
  return new Response(null, { status: 304, headers });
}

// The bundle directory of each build: Build_xx/bundles is a relative symlink to it in the repository.
const BUNDLE_DIRS = { Build_01: "WebGLBundles", Build_02: "WebGLBundles_LowSpec", Build_03: "WebGLBundles_LowSpec" };

// ---- Offline mode (offline.js) ----
// GET /api/offline-tree?build=Build_xx&part=build|bundles|root: the git tree (paths, sizes, blob shas) of
// the build's folder, its bundle directory (recursive) or the repository root (top level only), at the
// commit the site serves. The page downloads these files into a folder on the user's disk. GitHub's
// JSON is streamed through unread (no Worker CPU). X-Repo-Dir names the directory the paths are in.
async function offlineTree(env, url) {
  const build = url.searchParams.get("build") || "", part = url.searchParams.get("part");
  if (!/^Build_\d\d$/.test(build)) return json({ error: "Bad build" }, 400);
  const dir = part === "build" ? build : part === "bundles" ? BUNDLE_DIRS[build] : part === "root" ? "" : null;
  if (dir === null || dir === undefined) return json({ error: "Bad part" }, 400);
  const sha = await mainSha(env);
  const r = await fetch(`${REPO_API}/git/trees/${sha}${dir ? ":" + encodePath(dir) : ""}${dir ? "?recursive=1" : ""}`,
    { headers: ghHeaders(env, "application/vnd.github+json") });
  if (!r.ok) return json({ error: "GitHub " + r.status }, 502);
  return new Response(r.body, { headers: {
    "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store",
    "X-Repo-Dir": dir, "X-Repo-Sha": sha } });
}

// ---- Login and cloud saves (private GitHub repository) ----
// The repository SAVE_REPO (wrangler.toml) holds:
//   auth.json            {"username", "salt", "iterations", "hash", "secret"}  PBKDF2-SHA256 of the password;
//                        "secret" signs the session cookies. There is one account and no sign-up.
//   saves/<user>.json    the game's IndexedDB save files (written by cloud.js); each upload is a commit
// The Worker reaches it with the secret GITHUB_TOKEN or GH_SECRET (set in the dashboard): a fine-grained
// token with "Contents: read and write" on that repository only. The browser never sees it.
const COOKIE = "hks_session";
const SESSION_DAYS = 30;
const MAX_SAVE_BYTES = 40 * 1024 * 1024;   // GitHub contents API limit, with base64 overhead
const enc = new TextEncoder();

function b64(bytes) {
  const u8 = new Uint8Array(bytes);
  let s = "";
  for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000));
  return btoa(s);
}
function unb64(str) { return Uint8Array.from(atob(str), c => c.charCodeAt(0)); }
function b64url(bytes) { return b64(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, ""); }
function json(data, status = 200, extra = {}) {
  return new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...extra } });
}
function sameBytes(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}
function ghHeaders(env, accept) {
  return {
    "Authorization": "Bearer " + String(env.GITHUB_TOKEN || env.GH_SECRET).trim(),
    "Accept": accept,
    "User-Agent": "silksong-webport-worker",
    "X-GitHub-Api-Version": "2022-11-28",
  };
}
function ghUrl(env, path) {
  return `https://api.github.com/repos/${env.SAVE_REPO}/contents/${encodePath(path)}`;
}
// The file's raw Response (body not read), or null when the file does not exist.
async function ghFetch(env, path) {
  const r = await fetch(ghUrl(env, path) + "?ref=" + (env.SAVE_BRANCH || "main"), { headers: ghHeaders(env, "application/vnd.github.raw+json") });
  if (r.status === 404) return null;
  if (!r.ok) throw new Error("GitHub read " + r.status);
  return r;
}
async function ghRead(env, path) {
  const r = await ghFetch(env, path);
  return r ? r.text() : null;
}
// The blob sha of a file, or undefined if it does not exist. Read from its folder's listing, which
// has every entry's sha but no contents (a file's own metadata request depends on its size).
async function ghSha(env, path) {
  const slash = path.lastIndexOf("/");
  const dir = slash < 0 ? "" : path.slice(0, slash), name = path.slice(slash + 1);
  const r = await fetch(ghUrl(env, dir) + "?ref=" + (env.SAVE_BRANCH || "main") + "&t=" + Date.now(),
    { headers: ghHeaders(env, "application/vnd.github+json"), cf: { cacheTtl: 0 } });
  if (r.status === 404) return undefined;
  if (!r.ok) throw new Error("GitHub list " + r.status);
  const list = await r.json();
  const entry = Array.isArray(list) ? list.find(e => e.name === name) : null;
  return entry ? entry.sha : undefined;
}
// content is already base64. Saves are several MB and the free plan gives a Worker ~10 ms of CPU per
// request, so this only joins strings: the browser encodes, the Worker never touches the bytes.
async function ghWrite(env, path, content, message) {
  const branch = env.SAVE_BRANCH || "main";
  for (let attempt = 0; attempt < 3; attempt++) {
    // Replacing a file needs its current blob sha. A 409 means it changed meanwhile, a 422 that the sha
    // was missing: look it up again and retry.
    const sha = await ghSha(env, path);
    const r = await fetch(ghUrl(env, path), {
      method: "PUT",
      headers: { ...ghHeaders(env, "application/vnd.github+json"), "Content-Type": "application/json" },
      body: '{"message":' + JSON.stringify(message) + ',"branch":' + JSON.stringify(branch) +
        (sha ? ',"sha":' + JSON.stringify(sha) : "") + ',"content":"' + content + '"}',
    });
    if (r.ok) return;
    const detail = (await r.text()).slice(0, 300);
    console.log("GitHub write failed", r.status, "sha:", sha || "none", detail);
    if (r.status !== 409 && r.status !== 422) throw new Error("GitHub write " + r.status + " " + detail);
  }
  throw new Error("GitHub write conflict");
}

// Writes the file only if its blob sha is still expectedSha ("none" = the file must not exist yet).
// Returns the new blob sha, or null when the file changed meanwhile (GitHub answers 409, or 422 when a
// sha was expected but the file is gone, or none given but it exists).
async function ghWriteIf(env, path, content, message, expectedSha) {
  const branch = env.SAVE_BRANCH || "main";
  const r = await fetch(ghUrl(env, path), {
    method: "PUT",
    headers: { ...ghHeaders(env, "application/vnd.github+json"), "Content-Type": "application/json" },
    body: '{"message":' + JSON.stringify(message) + ',"branch":' + JSON.stringify(branch) +
      (expectedSha !== "none" ? ',"sha":' + JSON.stringify(expectedSha) : "") + ',"content":"' + content + '"}',
  });
  if (r.status === 409 || r.status === 422) {
    console.log("GitHub conditional write refused", r.status, "expected:", expectedSha);
    return null;
  }
  if (!r.ok) throw new Error("GitHub write " + r.status + " " + (await r.text()).slice(0, 300));
  const out = await r.json();   // small: commit and file metadata
  return (out.content && out.content.sha) || "";
}
// A blob's raw bytes by sha: unlike the file path, always the version the sha names.
async function ghBlob(env, sha) {
  const r = await fetch(`https://api.github.com/repos/${env.SAVE_REPO}/git/blobs/${sha}`,
    { headers: ghHeaders(env, "application/vnd.github.raw+json") });
  if (!r.ok) throw new Error("GitHub blob " + r.status);
  return r;
}

let authCache = null, authTime = 0;
async function loadAuth(env) {
  if (!(env.GITHUB_TOKEN || env.GH_SECRET) || !env.SAVE_REPO) return null;
  if (authCache && Date.now() - authTime < 5 * 60 * 1000) return authCache;
  const text = await ghRead(env, "auth.json");
  authCache = text ? JSON.parse(text) : null;
  authTime = Date.now();
  return authCache;
}
async function pbkdf2(password, salt, iterations) {
  const key = await crypto.subtle.importKey("raw", enc.encode(password), "PBKDF2", false, ["deriveBits"]);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt, iterations }, key, 256));
}
async function hmac(secret, data) {
  const key = await crypto.subtle.importKey("raw", unb64(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(data)));
}
async function makeSession(auth) {
  const payload = b64url(enc.encode(JSON.stringify({ u: auth.username, exp: Date.now() + SESSION_DAYS * 864e5 })));
  return payload + "." + b64url(await hmac(auth.secret, payload));
}
// Returns the user name of a valid session cookie, or null.
async function sessionUser(request, auth) {
  if (!auth) return null;
  const cookie = (request.headers.get("Cookie") || "").split(/;\s*/).find(c => c.startsWith(COOKIE + "="));
  if (!cookie) return null;
  const [payload, sig] = cookie.slice(COOKIE.length + 1).split(".");
  if (!payload || !sig) return null;
  if (!sameBytes(enc.encode(sig), enc.encode(b64url(await hmac(auth.secret, payload))))) return null;
  let data;
  try { data = JSON.parse(atob(payload.replace(/-/g, "+").replace(/_/g, "/"))); } catch { return null; }
  return data.u === auth.username && data.exp > Date.now() ? data.u : null;
}
function sessionCookie(value, maxAge, secure) {
  return `${COOKIE}=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}` + (secure ? "; Secure" : "");
}

async function handleApi(request, env, path) {
  let auth;
  try { auth = await loadAuth(env); } catch (e) { return json({ error: "Cloud storage unavailable: " + e.message }, 502); }
  if (!auth) {
    const hasToken = !!(env.GITHUB_TOKEN || env.GH_SECRET);
    return json({ error: hasToken
      ? "The GitHub token cannot read auth.json in " + env.SAVE_REPO + " (check the token's repository access)"
      : "Cloud saves are not configured" }, 503);
  }
  const secure = new URL(request.url).protocol === "https:";

  if (path === "api/login" && request.method === "POST") {
    let body;
    try { body = await request.json(); } catch { return json({ error: "Bad request" }, 400); }
    const hash = await pbkdf2(String(body.password || ""), unb64(auth.salt), auth.iterations);
    const ok = sameBytes(enc.encode(String(body.username || "")), enc.encode(auth.username)) & sameBytes(hash, unb64(auth.hash));
    if (!ok) {
      await new Promise(r => setTimeout(r, 1000));   // slow down guessing
      return json({ error: "Wrong username or password" }, 401);
    }
    return json({ user: auth.username }, 200, { "Set-Cookie": sessionCookie(await makeSession(auth), SESSION_DAYS * 86400, secure) });
  }
  if (path === "api/logout" && request.method === "POST") {
    return json({ user: null }, 200, { "Set-Cookie": sessionCookie("", 0, secure) });
  }

  const user = await sessionUser(request, auth);
  if (path === "api/me" && request.method === "GET") return json({ user });
  if (!user) return json({ error: "Not logged in" }, 401);

  const key = "saves/" + user + ".json";
  if (path === "api/saves" && request.method === "GET") {
    // The sha first, then the blob it names: the client gets a version and exactly its contents, and
    // uploads against that sha (X-Save-Sha) so a newer upload from another device is not overwritten.
    let sha, r;
    try {
      sha = await ghSha(env, key);
      if (!sha) return json({ files: {} }, 200, { "X-Save-Sha": "none" });
      r = await ghBlob(env, sha);
    } catch (e) { return json({ error: "Cloud storage unavailable: " + e.message }, 502); }
    // Streamed through unread (no CPU spent on the save data).
    return new Response(r.body, { headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", "X-Save-Sha": sha } });
  }
  if (path === "api/saves" && request.method === "PUT") {
    // Body: the save JSON, base64-encoded by cloud.js (GitHub's contents API takes base64).
    const content = await request.text();
    if (content.length > MAX_SAVE_BYTES) return json({ error: "Too large" }, 413);
    if (!content || !/^[A-Za-z0-9+/]/.test(content)) return json({ error: "Bad request" }, 400);
    const message = "Save " + new Date().toISOString();
    // X-Base-Sha: the version the upload was made from (cloud.js). "unknown" never matches, so the client
    // merges first. Without the header (older cloud.js) the file is replaced as before.
    const baseSha = request.headers.get("X-Base-Sha");
    if (baseSha) {
      if (!/^([0-9a-f]{40}|none)$/.test(baseSha)) return json({ error: "Save changed on another device" }, 409);
      let sha;
      try { sha = await ghWriteIf(env, key, content, message, baseSha); }
      catch (e) { return json({ error: "Cloud storage unavailable: " + e.message }, 502); }
      if (sha === null) return json({ error: "Save changed on another device" }, 409);
      return json({ ok: true, sha }, 200, { "X-Save-Sha": sha });
    }
    try { await ghWrite(env, key, content, message); }
    catch (e) { return json({ error: "Cloud storage unavailable: " + e.message }, 502); }
    return json({ ok: true });
  }
  return json({ error: "Not found" }, 404);
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === "/api/offline-tree") return offlineTree(env, url);
    if (url.pathname.startsWith("/api/")) return handleApi(request, env, url.pathname.slice(1));
    if (request.method !== "GET" && request.method !== "HEAD") return new Response("Method Not Allowed", {status:405,headers:{Allow:"GET, HEAD"}});
    let rawPath;
    try { rawPath = decodeURIComponent(url.pathname.slice(1)); } catch { return new Response("Bad Request",{status:400}); }
    const path = sanitizePath(rawPath);
    if (path === null) return new Response("Bad Request",{status:400});
    const isDir = rawPath === "" || rawPath.endsWith("/");

    // Resolve the builds' bundle directories, which are relative symlinks in GitHub.
    const m = /^(Build_\d\d)\/bundles(\/|$)/.exec(path);
    const githubPath = m && BUNDLE_DIRS[m[1]] ? BUNDLE_DIRS[m[1]] + path.slice(m[1].length + 8) : path;

    if (path === "" || path === "index.html") {
      const response = await homePage(env, ctx, url.origin);
      return request.method === "HEAD" ? new Response(null,{status:response.status,headers:response.headers}) : response;
    }

    // Directory URL: serve its index.html just like Python SimpleHTTPRequestHandler.
    if (isDir) {
      const indexPath = githubPath ? githubPath + "/index.html" : "index.html";
      const { response: indexResp, hit } = await repoFile(env, ctx, url.origin, indexPath);
      if (indexResp.ok) {
        const headers = proxyHeaders(indexResp, "text/html; charset=utf-8", indexPath, hit);
        if (notModified(request, headers)) return notModifiedResponse(indexResp, headers);
        return new Response(request.method === "HEAD" ? null : indexResp.body,{status:200,headers});
      }
      const listing = await directoryListing(env, githubPath);
      if (listing) return request.method === "HEAD" ? new Response(null,{status:listing.status,headers:listing.headers}) : listing;
      return new Response("Not found: " + path,{status:404});
    }

    // Serve file bodies as streams; large WebGL assets are not buffered into Worker memory.
    const { response: upstream, hit } = await repoFile(env, ctx, url.origin, githubPath);
    if (upstream.ok) {
      const headers = proxyHeaders(upstream, contentType(path), githubPath, hit);
      if (path.endsWith(".gz")) headers.set("Content-Encoding","gzip");
      else if (path.endsWith(".br")) headers.set("Content-Encoding","br");
      if (notModified(request, headers)) return notModifiedResponse(upstream, headers);
      return new Response(request.method === "HEAD" ? null : upstream.body,{status:upstream.status,headers});
    }
    // Only a missing file can be a directory; any other failure is reported as it is.
    if (upstream.status !== 404) return new Response("GitHub " + upstream.status + " for " + path, { status: 502 });
    const listing = await directoryListing(env, path);
    if (listing) return Response.redirect(url.origin + "/" + encodePath(path) + "/",302);
    return new Response("Not found: " + path + " (GitHub " + upstream.status + ")",{status:404});
  }
};
