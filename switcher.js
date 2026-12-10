// Floating build switcher for the build pages (<root>/Build_xx/index.html loads ../switcher.js).
// Switch build, go back to the home page, or hide the bar. The chosen build and the hidden state are
// remembered in localStorage; the home page opens the remembered build directly.
(function () {
  var KEY = "hks.build", HIDDEN = "hks.barHidden";
  var root = new URL("../", location.href);
  var current = new URL(".", location.href).pathname.split("/").filter(Boolean).pop();

  function get(k) { try { return localStorage.getItem(k); } catch (e) { return null; } }
  function set(k, v) { try { v ? localStorage.setItem(k, v) : localStorage.removeItem(k); } catch (e) {} }

  var css = document.createElement("style");
  css.textContent =
    "#hks-bar,#hks-tab{position:fixed;top:8px;left:50%;transform:translateX(-50%);z-index:2147483647;" +
    "font:12px/1 -apple-system,system-ui,sans-serif;color:#eee;background:rgba(0,0,0,.55);" +
    "-webkit-backdrop-filter:blur(6px);backdrop-filter:blur(6px);border-radius:999px}" +
    "#hks-bar{display:flex;gap:2px;padding:3px}" +
    "#hks-bar a,#hks-bar button{all:unset;cursor:pointer;padding:6px 10px;border-radius:999px;white-space:nowrap}" +
    "#hks-bar a:hover,#hks-bar button:hover{background:rgba(255,255,255,.12)}" +
    "#hks-bar .on{background:rgba(255,255,255,.22);cursor:default}" +
    "#hks-tab{all:unset;position:fixed;top:0;left:50%;transform:translateX(-50%);z-index:2147483647;cursor:pointer;" +
    "width:40px;height:10px;border-radius:0 0 8px 8px;background:rgba(0,0,0,.45);opacity:.5}" +
    "#hks-tab:hover{opacity:1}";
  document.head.appendChild(css);

  var bar = document.createElement("div");
  bar.id = "hks-bar";
  var tab = document.createElement("button");
  tab.id = "hks-tab";
  tab.title = "Show build bar";

  // Keep keyboard focus on the game canvas when the bar is clicked.
  function noFocus(el) { el.addEventListener("mousedown", function (e) { e.preventDefault(); }); return el; }

  function item(tag, text, onClick) {
    var el = noFocus(document.createElement(tag));
    el.textContent = text;
    if (onClick) el.addEventListener("click", onClick);
    bar.appendChild(el);
    return el;
  }

  function show(visible) {
    bar.style.display = visible ? "" : "none";
    tab.style.display = visible ? "none" : "";
    set(HIDDEN, visible ? null : "1");
  }

  // Leaving the page cancels a cloud upload still in flight (saves are too large to send on unload), and
  // the next build would read the older cloud copy: finish the upload first (../cloud.js), 20 s at most.
  var leaving = false;
  function leave(url, el) {
    if (leaving) return;
    leaving = true;
    if (!window.hksCloudFlush) { location.href = url; return; }
    el.textContent = "Saving…";
    var go = function () { location.href = url; };
    Promise.race([window.hksCloudFlush(), new Promise(function (r) { setTimeout(r, 20000); })]).then(go, go);
  }

  var home = item("a", "Home");
  home.href = new URL("?home", root).href;
  home.addEventListener("click", function (e) {
    if (!window.hksCloudFlush || e.ctrlKey || e.metaKey || e.shiftKey || e.button !== 0) return;
    e.preventDefault();
    leave(home.href, home);
  });

  fetch(new URL("builds.json", root), { cache: "no-cache" })
    .then(function (r) { return r.json(); })
    .catch(function () { return []; })
    .then(function (builds) {
      builds.forEach(function (b) {
        var el = item("button", b.name || b.folder, function () {
          if (b.folder === current) return;
          if (!confirm("Switch to " + (b.name || b.folder) + "? The game will reload; unsaved progress is lost.")) return;
          set(KEY, b.folder);
          // Offline mode (?offline, ../offline.js) carries over to the other build.
          var off = new URLSearchParams(location.search).get("offline");
          leave(new URL(b.folder + "/" + (off === null ? "" : off ? "?offline=" + encodeURIComponent(off) : "?offline"), root).href, el);
        });
        if (b.folder === current) el.className = "on";
      });
      item("button", "×", function () { show(false); }).title = "Hide";
    });

  noFocus(tab).addEventListener("click", function () { show(true); });
  document.body.appendChild(bar);
  document.body.appendChild(tab);
  show(get(HIDDEN) !== "1");
  if (current) set(KEY, current);   // opening a build directly also counts as choosing it
})();
