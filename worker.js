const REPO = "Mzeoi/silksong-webport";
const BRANCH = "main";
const RAW = `https://raw.githubusercontent.com/${REPO}/${BRANCH}/`;
const API = `https://api.github.com/repos/${REPO}/contents/`;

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
async function githubContents(path) {
  return fetch(API + encodePath(path) + "?ref=" + BRANCH, {
    headers: { "User-Agent": "cloudflare-worker", "Accept": "application/vnd.github.v3+json" },
    cf: { cacheTtl: 60, cacheEverything: true }
  });
}
async function directoryListing(path) {
  const response = await githubContents(path);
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
async function homePage() {
  const resp = await fetch(RAW + "builds.json", { cf: { cacheTtl: 60, cacheEverything: true } });
  if (!resp.ok) return new Response("Unable to load builds.json", { status: 502 });
  const builds = await resp.json();
  const valid = [];
  for (const build of builds) {
    if (!build || typeof build.folder !== "string") continue;
    const check = await fetch(RAW + encodePath(build.folder) + "/index.html", { method: "HEAD" });
    if (check.ok) valid.push(build);
  }
  const items = valid.map(b => {
    const folder = escapeHtml(b.folder);
    const name = escapeHtml(b.name || b.folder);
    const desc = escapeHtml(b.description || "").replace(/\n/g, "<br>");
    return `<li><a href="/${folder}/">${name}</a><p>${desc}</p></li>`;
  }).join("") || "<li>builds.json 里没有可用的 build</li>";
  const html = `<!DOCTYPE html><html lang="zh"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Builds</title><style>body{font:16px/1.6 -apple-system,system-ui,sans-serif;max-width:560px;margin:80px auto;padding:0 20px;color:#222}h1{font-size:20px;font-weight:500;margin-bottom:40px}ul{list-style:none;padding:0}li{margin-bottom:32px}a{color:inherit;font-weight:500}p{margin:4px 0 0;color:#777}</style></head><body><h1>Builds</h1><ul>${items}</ul></body></html>`;
  return new Response(html, { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-cache" } });
}

export default {
  async fetch(request) {
    const url = new URL(request.url);
    if (request.method !== "GET" && request.method !== "HEAD") return new Response("Method Not Allowed", {status:405,headers:{Allow:"GET, HEAD"}});
    let rawPath;
    try { rawPath = decodeURIComponent(url.pathname.slice(1)); } catch { return new Response("Bad Request",{status:400}); }
    const path = sanitizePath(rawPath);
    if (path === null) return new Response("Bad Request",{status:400});
    const isDir = rawPath === "" || rawPath.endsWith("/");

    // Resolve the builds' bundle directories, which are relative symlinks in GitHub.
    const githubPath = path.startsWith("Build_01/bundles")
      ? path.replace(/^Build_01\/bundles/, "WebGLBundles")
      : path.startsWith("Build_02/bundles")
        ? path.replace(/^Build_02\/bundles/, "WebGLBundles_LowSpec")
        : path;

    if (path === "" || path === "index.html") {
      const response = await homePage();
      return request.method === "HEAD" ? new Response(null,{status:response.status,headers:response.headers}) : response;
    }

    // Directory URL: serve its index.html just like Python SimpleHTTPRequestHandler.
    if (isDir) {
      const indexPath = githubPath ? githubPath + "/index.html" : "index.html";
      const indexResp = await fetch(RAW + encodePath(indexPath), { cf: { cacheTtl: 60, cacheEverything: true } });
      if (indexResp.ok) {
        const headers = new Headers(indexResp.headers);
        headers.set("Content-Type","text/html; charset=utf-8");
        headers.set("Cache-Control","no-cache");
        return new Response(request.method === "HEAD" ? null : indexResp.body,{status:200,headers});
      }
      const listing = await directoryListing(githubPath);
      if (listing) return request.method === "HEAD" ? new Response(null,{status:listing.status,headers:listing.headers}) : listing;
      return new Response("Not found: " + path,{status:404});
    }

    // Serve file bodies as streams; large WebGL assets are not buffered into Worker memory.
    const upstream = await fetch(RAW + encodePath(githubPath), { cf: { cacheTtl: 60, cacheEverything: true } });
    if (upstream.ok) {
      const headers = new Headers(upstream.headers);
      headers.set("Content-Type",contentType(path));
      headers.set("Cache-Control","no-cache");
      headers.set("Access-Control-Allow-Origin","*");
      if (path.endsWith(".gz")) headers.set("Content-Encoding","gzip");
      else if (path.endsWith(".br")) headers.set("Content-Encoding","br");
      return new Response(request.method === "HEAD" ? null : upstream.body,{status:upstream.status,headers});
    }
    const listing = await directoryListing(path);
    if (listing) return Response.redirect(url.origin + "/" + encodePath(path) + "/",302);
    return new Response("Not found: " + path,{status:404});
  }
};
