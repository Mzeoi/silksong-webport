// Loading progress and FPS counter for the build pages (loaded before the Unity loader).
//
// Loading has two phases:
//   1. Unity downloads and starts the player: its progress callback fills #unity-progress-bar-full,
//      which is watched here (the template's own bar is hidden).
//   2. The game preloads its Addressables bundles before the title menu appears. The canvas stays black
//      meanwhile; progress is the number of distinct bundles seen (network requests, and the loader's
//      [UnityCache] lines for bundles served from its cache) against the count the last visit needed.
// The overlay goes away when the title menu is up (WebGLPortCredit logs a line in development builds;
// otherwise the bundle requests stop) and prints the latest log line underneath the bar.
(function () {
  var build = new URL(".", location.href).pathname.split("/").filter(Boolean).pop() || "build";
  var COUNT_KEY = "hks.bundles." + build;
  var READY_LOG = "[WebGLPortCredit]";
  var QUIET_MS = 4000;                  // no new bundle for this long: the menu is up
  var DOWNLOAD_SHARE = 0.35;            // part of the bar for phase 1
  var expected = +localStorage.getItem(COUNT_KEY) || 500;

  var css = document.createElement("style");
  css.textContent =
    "#unity-loading-bar{display:none!important}" +
    "#hks-load{position:fixed;left:50%;bottom:24px;transform:translateX(-50%);z-index:2147483646;width:300px;" +
    "display:flex;flex-direction:column;gap:7px;padding:10px 14px;border-radius:10px;pointer-events:none;" +
    "background:rgba(0,0,0,.6);color:#ddd;font:12px/1.4 -apple-system,system-ui,sans-serif;transition:opacity .4s}" +
    "#hks-load .track{height:2px;background:rgba(255,255,255,.15);overflow:hidden}" +
    "#hks-load .fill{height:100%;width:0;background:#eee;transition:width .2s}" +
    "#hks-load .log{color:#888;font:11px/1.4 ui-monospace,Menlo,monospace;white-space:nowrap;" +
    "overflow:hidden;text-overflow:ellipsis;min-height:1.4em}" +
    "#hks-fps{position:fixed;top:8px;left:8px;z-index:2147483647;padding:6px 10px;border-radius:999px;" +
    "background:rgba(0,0,0,.55);color:#eee;font:12px/1 ui-monospace,Menlo,monospace;cursor:pointer;user-select:none}" +
    "#hks-fps.dim{opacity:.25}";
  document.head.appendChild(css);

  // ---------- loading overlay ----------
  var box = document.createElement("div");
  box.id = "hks-load";
  box.innerHTML = '<div class="pct">Loading</div><div class="track"><div class="fill"></div></div><div class="log"></div>';
  var pctEl = box.querySelector(".pct"), fill = box.querySelector(".fill"), logEl = box.querySelector(".log");
  document.body.appendChild(box);

  var seen = {};
  // Count each bundle once, whether it came from the network or from the loader's cache.
  function addBundle(url) {
    var name = url.slice(url.lastIndexOf("/") + 1).split("?")[0];
    if (seen[name]) return;
    seen[name] = 1;
    bundles++;
    lastBundle = Date.now();
    render();
  }
  var unityProgress = 0, started = false, bundles = 0, done = false, lastLog = null, queued = false;
  // Cheap callers only mark the overlay dirty; it is redrawn at most 4 times a second.
  function render() {
    if (done || queued) return;
    queued = true;
    setTimeout(draw, 250);
  }
  function draw() {
    queued = false;
    if (done) return;
    if (lastLog !== null) {
      logEl.textContent = String(lastLog).slice(0, 200).replace(/https?:\/\/\S*\/([^\/\s']+)/g, "$1");
      lastLog = null;
    }
    var p, text;
    if (!started) {
      p = DOWNLOAD_SHARE * unityProgress;
      text = (unityProgress < 0.9 ? "Downloading " : "Starting ") + Math.floor(unityProgress * 100) + "%";
    } else {
      var f = Math.min(bundles / expected, 0.99);
      p = DOWNLOAD_SHARE + (1 - DOWNLOAD_SHARE) * f;
      text = "Loading game data " + Math.floor(f * 100) + "%  ·  " + bundles + " / ~" + expected;
    }
    fill.style.width = (p * 100).toFixed(1) + "%";
    pctEl.textContent = text;
  }

  var observers = [];
  function watch(o, target, options) { observers.push(o); o.observe(target, options); }
  var unityFill = document.querySelector("#unity-progress-bar-full");
  if (unityFill) {
    watch(new MutationObserver(function () {
      unityProgress = (parseFloat(unityFill.style.width) || 0) / 100;
      render();
    }), unityFill, { attributes: true, attributeFilter: ["style"] });
  }
  // The template hides its own loading bar once the player is running.
  var unityBar = document.querySelector("#unity-loading-bar");
  if (unityBar) {
    watch(new MutationObserver(function () {
      if (unityBar.style.display === "none" && unityProgress > 0) { started = true; render(); }
    }), unityBar, { attributes: true, attributeFilter: ["style"] });
  }

  if (window.PerformanceObserver) {
    try {
      var po = new PerformanceObserver(function (list) {
        list.getEntries().forEach(function (e) { if (/\.bundle(\?|$)/.test(e.name)) addBundle(e.name); });
      });
      po.observe({ type: "resource", buffered: true });
      observers.push(po);
    } catch (e) {}
  }

  var hooked = {};
  function finish() {
    if (done) return;
    done = true;
    observers.forEach(function (o) { o.disconnect(); });
    for (var level in hooked) console[level] = hooked[level];   // no cost left once the game runs
    // A run that saw far fewer bundles than expected (cut short) does not lower the estimate.
    if (bundles > expected * 0.8) { try { localStorage.setItem(COUNT_KEY, String(bundles)); } catch (e) {} }
    fill.style.width = "100%";
    pctEl.textContent = "Ready";
    box.style.opacity = "0";
    setTimeout(function () { box.remove(); }, 450);
  }

  // Print the game's log under the bar, and spot the title menu.
  ["log", "info", "warn", "error"].forEach(function (level) {
    var orig = hooked[level] = console[level];
    console[level] = function (msg) {
      orig.apply(console, arguments);
      if (typeof msg === "string" && msg.charCodeAt(0) === 91 && msg.lastIndexOf(READY_LOG, 0) === 0) { finish(); return; }
      if (typeof msg === "string" && msg.lastIndexOf("[UnityCache]", 0) === 0) {
        var m = /'([^']+\.bundle)'/.exec(msg);
        if (m) addBundle(m[1]);
      }
      lastLog = msg;
      render();
    };
  });
  // Release builds print no game log, so the usual end of loading is the bundle requests going quiet.
  var lastBundle = Date.now();
  var quiet = setInterval(function () {
    if (done) { clearInterval(quiet); return; }
    if (started && bundles > 20 && Date.now() - lastBundle > QUIET_MS) finish();
  }, 1000);
  setTimeout(finish, 10 * 60 * 1000);   // never cover the game for good
  render();

  // ---------- FPS counter (click to dim) ----------
  var fps = document.createElement("div");
  fps.id = "hks-fps";
  fps.title = "Frames per second (click to dim)";
  fps.textContent = "-- fps";
  if (localStorage.getItem("hks.fpsDim") === "1") fps.className = "dim";
  fps.addEventListener("mousedown", function (e) { e.preventDefault(); });
  fps.addEventListener("click", function () {
    var dim = fps.classList.toggle("dim");
    try { localStorage.setItem("hks.fpsDim", dim ? "1" : "0"); } catch (e) {}
  });
  document.body.appendChild(fps);

  var frames = 0, last = performance.now();
  (function tick(now) {
    frames++;
    if (now - last >= 1000) {
      fps.textContent = Math.round(frames * 1000 / (now - last)) + " fps";
      frames = 0;
      last = now;
    }
    requestAnimationFrame(tick);
  })(last);
})();
