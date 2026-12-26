// panel.js —— AU 字幕助手 v1.4.0
// 流程：读当前文档 → 调 Python 识别 → 生成句级时间轴 → 写进 Audition 标记轨道
(function () {
  "use strict";

  var CS = new CSInterface();

  // --- Node 桥（CEP 需要 --enable-nodejs）---
  var node = { fs: null, path: null, cp: null };
  try {
    if (typeof require === "function") {
      node.fs = require("fs");
      node.path = require("path");
      node.cp = require("child_process");
    }
  } catch (e) { /* 无 node：只读模式 */ }

  // 安装器会在 js/root.js 里写 window.AU_ROOT（插件实际安装目录）。
  // 读不到时不再回退到某个写死的本机路径，而是按面板自己的位置推：
  //   目录联接（开发/dev-sync）时 index.html 在 <插件根>/panel 下 → 上一级就是插件根；
  //   复制安装时面板是独立目录 → 只能退到面板目录，并提示重跑 install.bat。
  var PANEL_DIR = (function () {
    // CEP 里 location.href 是 file:///C:/... 形式，先换成普通路径
    var s = String((window.location && window.location.href) || "").replace(/[?#].*$/, "");
    if (/^file:\/*/i.test(s)) {
      s = s.replace(/^file:\/*/i, "");
      if (/^\/[A-Za-z]:\//.test(s)) { s = s.slice(1); }              // file:///C:/x → C:/x
      else if (!/^[A-Za-z]:\//.test(s)) { s = "//" + s; }            // UNC：file://server/share
    }
    var i = s.lastIndexOf("/");
    return i > 0 ? s.slice(0, i) : "";
  })();
  var ROOT = toSlashPath(window.AU_ROOT);   // toSlashPath() 在下面定义，函数声明会提升
  var ROOT_FALLBACK = false;
  if (!ROOT && PANEL_DIR) {
    ROOT = toSlashPath(/\/panel$/i.test(PANEL_DIR) ? PANEL_DIR.replace(/\/panel$/i, "") : PANEL_DIR);
    ROOT_FALLBACK = true;
  }
  var OUT_DIR = (ROOT || ".") + "/out";
  // --- 输出目录约定 ---
  // out/          只放"运行态缓存 + 日志"（心跳、调试日志、标记导出、IPC 文件），清掉也不影响数据；
  // out/<音频名>/ 每个音频自己的产出（识别 json、打标 csv、列表快照、气口清单、剪前备份…）；
  // settings.json 放插件根目录（用户数据，不能被当成缓存清掉）。
  function safeBase(s) {
    return String(s || "").replace(/[\\\/:*?"<>|]+/g, "_").replace(/^\.+/, "").replace(/[\s.]+$/, "").slice(0, 60);
  }
  function ensureDir(p) {
    try {
      if (node.fs && p && !node.fs.existsSync(p)) { node.fs.mkdirSync(p, { recursive: true }); }
    } catch (e) { }
    return p;
  }
  function curAudioBase() {
    var b = "";
    if (state && state.jsonPath) { b = String(state.jsonPath).replace(/^.*[\\\/]/, "").replace(/\.json$/i, ""); }
    if (!b) {
      var p = (state && state.doc && (state.doc.path || state.doc.filePath)) || (state && state.lastAudio) || "";
      b = String(p).replace(/^.*[\\\/]/, "").replace(/\.[^.]+$/, "");
    }
    if (!b && state && state.doc && state.doc.displayName) {
      // 未保存过的文档没有 path（AU 里 path 是空串），用显示名当基准名，
      // 否则产出会全部落到 out/ 根目录，和别的音频的缓存混在一起。
      b = String(state.doc.displayName);
    }
    return safeBase(b);
  }
  // 当前音频的输出目录 out/<音频名>；还不知道是哪个音频时返回空串
  function docDir() {
    var b = curAudioBase();
    if (!b) { return ""; }
    return ensureDir(OUT_DIR + "/" + b);
  }
  // 换文档后，如果这个音频以前识别过，就直接认领 out/<音频名>/<音频名>.json（字幕文件跟着它走）
  function adoptDocJson() {
    if (state.jsonPath) { return; }
    var b = curAudioBase();
    if (!b) { return; }
    var p = OUT_DIR + "/" + b + "/" + b + ".json";
    try { if (node.fs && node.fs.existsSync(p)) { state.jsonPath = p; } } catch (e) { }
  }
  // 当前音频的产出文件；音频未知时退回 out/（保持老行为）
  function docFile(name) {
    var d = docDir();
    return d ? (d + "/" + name) : (OUT_DIR + "/" + name);
  }
  // CEP 里 location.reload() / 关开扩展经常留下"僵尸页面"：它还在跑旧脚本、还在写同一个
  // out/*.json，于是两个实例互相覆盖（实测 heartbeat 的 iid 一闪一闪，列表时间被打回旧值）。
  // 约定：最后加载的那个页面是主人（写 panel_owner.json），别的实例看到主人不是自己就静默。
  var ZOMBIE = false;
  var DBG_FILE = OUT_DIR + "/panel_dbg.log";
  function dbg(tag, msg) {
    try {
      if (!node.fs) { return; }
      node.fs.appendFileSync(DBG_FILE, new Date().toISOString() + " " + tag + " " + (msg === undefined ? "" : msg) + "\n");
    } catch (e) { }
  }
  var ASR_DIR = ROOT + "/asr";
  // 打包版用 runtime/python/python.exe；开发环境用 asr/.venv
  var PACK_ROOT = "";
  var PY = "";
  function packRootOf(raw) {
    var p = String(raw == null ? "" : raw).replace(/^\s+|\s+$/g, "");
    p = p.split(String.fromCharCode(92)).join("/").replace(/\/+$/, "");
    if (!p) { return ""; }
    if (/\.exe$/i.test(p)) { p = p.slice(0, p.lastIndexOf("/")); }
    if (/\/python$/i.test(p) || /\/models$/i.test(p) || /\/asr_engine$/i.test(p)) {
      p = p.slice(0, p.lastIndexOf("/"));
    }
    return p;
  }
  function currentPackRoot() {
    var el = $("inpPackRoot");
    return packRootOf((el && el.value) ? el.value : PACK_ROOT);
  }
  function resolvePython() {
    var r = currentPackRoot();
    var cands = r ? [r + "/python/python.exe"] : [];
    cands.push(ROOT + "/runtime/python/python.exe");
    for (var i = 0; i < cands.length; i++) {
      try { if (node.fs && node.fs.existsSync(cands[i])) { return cands[i]; } } catch (e) { }
    }
    return cands[0];
  }
  var ASR_PY = ASR_DIR + "/transcribe.py";
  var GGUF06 = "";
  var SV_MODEL = "";
  var SPX_ROOT = "";
  var SPX_PY = "";
  var SPX_MODEL = "";
  var SUB_PREFIX = "[S] ";

  var state = { segments: [], pool: [], tsvPath: null, busy: false, doc: {}, active: -1, activeX: -1, synced: false, marksDirty: false, extra: [], lastAudio: "", playing: false, ph: null, phAt: 0, stall: 0, holdUntil: 0, dur: 0, sr: 0, pick: null };

  function $(id) { return document.getElementById(id); }
  function on(id, fn) {
    var el = $(id);
    if (el) { el.addEventListener("click", fn); }
    return el;
  }

  function setStatus(text, kind) {
    $("status").textContent = text;
    $("dot").className = "dot" + (kind ? " " + kind : "");
  }

  function log(line) {
    var out = $("out");
    out.textContent += (out.textContent ? "\n" : "") + line;
    out.scrollTop = out.scrollHeight;
  }

  function logLine(text) { log(text); }

  function clearLog() { $("out").textContent = ""; }

  // --- ExtendScript 调用 ---
  // AU 的脚本引擎是单线程、按调用顺序排队的：它正在打开大文件、或者弹着模态框时，
  // 每个 evalScript 都得等它回到消息循环。这里量一下耗时（>400ms 记进 panel_dbg.log），
  // docPoll 也据此“一次只飞一个”，不许把调用堆成队。
  var JSXQ = { inflight: 0, slow: 0 };
  function jsx(script, timeoutMs) {
    var t0 = Date.now();
    JSXQ.inflight += 1;
    return new Promise(function (resolve) {
      var done = false, tid = 0;
      function fin(v) {
        if (done) { return; }
        done = true;
        JSXQ.inflight = Math.max(0, JSXQ.inflight - 1);
        var ms = Date.now() - t0;
        if (ms > 400) {
          JSXQ.slow += 1;
          try { dbg("jsx", ms + "ms q=" + JSXQ.inflight + " " + String(script).slice(0, 32)); } catch (e1) { }
        }
        if (tid) { clearTimeout(tid); tid = 0; }
        resolve(v == null ? "" : String(v));
      }
      // CEP 的 evalScript 偶尔永远不回调；没有超时的话调用方会一直挂着
      if (timeoutMs > 0) {
        tid = setTimeout(function () { fin("ERR TIMEOUT"); }, timeoutMs);
      }
      try {
        CS.evalScript(script, function (res) { fin(res); });
      } catch (e) {
        fin("ERR " + (e && e.message ? e.message : e));
      }
    });
  }

  function jsxJSON(script) {
    return jsx(script).then(function (raw) {
      if (!raw) { return null; }
      if (raw.indexOf("ERR") === 0) { return null; }
      try { return JSON.parse(raw); } catch (e) { return null; }
    });
  }

  function fmtTime(sec) {
    sec = Math.max(0, sec || 0);
    var m = Math.floor(sec / 60);
    var s = sec - m * 60;
    var whole = Math.floor(s);
    var ms = Math.round((s - whole) * 1000);
    if (ms === 1000) { ms = 0; whole += 1; }
    var pad = function (n, w) { var t = String(n); while (t.length < w) { t = "0" + t; } return t; };
    return pad(m, 2) + ":" + pad(whole, 2) + "." + pad(ms, 3);
  }

  // --- 设置记忆（只记这些；标准文稿每次都换，不记）---
  var SETTINGS = [
    { id: "chkCpu", key: "au_cpu", check: true },
    { id: "selLang", key: "au_lang" },
    { id: "inpChars", key: "au_chars" },
    { id: "inpHard", key: "au_hard" },
    { id: "inpDup", key: "au_dupmin" },
    { id: "inpOffset", key: "au_offset" },
    { id: "chkSeg", key: "au_seg", check: true },
    { id: "chkSnap", key: "au_snap", check: true },
    { id: "inpSnapWin", key: "au_snapwin" },
    { id: "inpNoiseDb", key: "au_noisedb" },
    { id: "inpSplit", key: "au_split" },
    { id: "inpSnapDb", key: "au_snapdb" },
    { id: "chkFollow", key: "au_follow", check: true },
    { id: "inpScroll", key: "au_scroll" },
    { id: "chkAI", key: "au_ai", check: true },
    { id: "inpApiBase", key: "au_apibase" },
    { id: "inpApiModel", key: "au_apimodel" },
    { id: "inpApiKey", key: "au_apikey" },
    { id: "inpAiBatch", key: "au_aibatch" },
    { id: "chkBreathe", key: "au_breathe", check: true },
    { id: "inpPackRoot", key: "au_packdir" },
    { id: "selEngine", key: "au_engine" },
    { id: "chkBar", key: "au_bar", check: true },
    { id: "inpBarFont", key: "au_barfont" },
    { id: "inpBarAlpha", key: "au_baralpha" },
    { id: "inpBarDy", key: "au_bardy" },
    { id: "inpSyncMs", key: "au_syncms" },
    { id: "chkClean", key: "au_clean", check: true },
    { id: "inpCleanDays", key: "au_cleandays" }
  ];

  var SETTINGS_PATH = ROOT + "/settings.json";   // 设置是用户数据，不放 out/（out/ 能被随手清空）
  var LEGACY_SETTINGS = OUT_DIR + "/settings.json";   // 老版本的位置，读到就自动搬走
  // 设置里「写入 AU 标记 / 自动同步AU标记」已合并，这里是"合并后第一次保存"的标记

  function settingsRead() {
    var data = null;
    var legacy = false;
    try {
      if (node.fs && node.fs.existsSync(SETTINGS_PATH)) {
        data = JSON.parse(node.fs.readFileSync(SETTINGS_PATH, "utf8"));
      } else if (node.fs && node.fs.existsSync(LEGACY_SETTINGS)) {
        data = JSON.parse(node.fs.readFileSync(LEGACY_SETTINGS, "utf8"));
        legacy = true;
      }
    } catch (e) { data = null; }
    // 老版本把设置存在 out/ 里：读到就搬到插件根目录，顺手把旧的删掉（out/ 只留缓存）
    if (data && legacy) {
      try {
        node.fs.writeFileSync(SETTINGS_PATH, JSON.stringify(data, null, 1), "utf8");
        node.fs.unlinkSync(LEGACY_SETTINGS);
        dbg("settings", "migrated out/settings.json -> ./settings.json");
      } catch (e3) { }
    }
    if (!data) {
      try {
        if (window.localStorage) {
          var raw = window.localStorage.getItem("au_settings");
          if (raw) { data = JSON.parse(raw); }
        }
      } catch (e2) { data = null; }
    }
    return data || null;
  }

  function loadSettings() {
    var data = settingsRead();
    dbg("settings", data ? ("loaded " + Object.keys(data).length + " keys, file=" + SETTINGS_PATH) : "none");
    if (!data) { return; }
    SETTINGS.forEach(function (it) {
      var el = $(it.id);
      if (!el) { return; }
      var v = data[it.key];
      if (v === undefined || v === null || v === "") { return; }
      if (it.check) { el.checked = (v === "1" || v === true); }
      else {
        el.value = String(v);
        // 旧设置里可能存着 tiny/small/base，这些模型已经不在列表里
        if (el.tagName === "SELECT" && el.selectedIndex < 0 && el.options.length) {
          el.selectedIndex = 0;
        }
      }
    });
  }

  function saveSettings() {
    // 先读回来再覆盖：不认识的键（老版本留下的 au_* 之类）原样保留
    var data = settingsRead() || {};
    SETTINGS.forEach(function (it) {
      var el = $(it.id);
      if (!el) { return; }
      data[it.key] = it.check ? (el.checked ? "1" : "0") : String(el.value);
    });
    try {
      if (node.fs) {
        if (!node.fs.existsSync(OUT_DIR)) { node.fs.mkdirSync(OUT_DIR, { recursive: true }); }
        node.fs.writeFileSync(SETTINGS_PATH, JSON.stringify(data, null, 2), "utf8");
        return;
      }
    } catch (e) { log("[!] 设置保存失败：" + e.message); }
    try {
      if (window.localStorage) { window.localStorage.setItem("au_settings", JSON.stringify(data)); }
    } catch (e2) { log("[!] 设置保存失败：" + e2.message); }
  }

  function bindSettings() {
    SETTINGS.forEach(function (it) {
      var el = $(it.id);
      if (!el) { return; }
      el.addEventListener("change", saveSettings);
      el.addEventListener("input", saveSettings);
    });
    // 「同步周期」改完立刻生效（其余设置要重载面板，这条不用）
    var elSync = $("inpSyncMs");
    if (elSync) {
      elSync.addEventListener("change", function () { if (DOCPOLL.kick) { DOCPOLL.kick(); } });
    }
  }

  // --- out/ 缓存定期清理（设置 → 缓存清理）---
  // 只清可再生的产物：导出音频、中间 json/srt、日志、空目录。
  // 不动运行态文件（state.txt / panel_*.json …），也不动 backup/ 里的剪前备份。
  var CLEAN_TIMER = null;
  function cleanDays() {
    var el = $("inpCleanDays");
    var n = el ? Math.round(Number(el.value)) : 7;
    if (!(n >= 1)) { n = 7; }
    return Math.min(90, n);
  }
  function cleanOn() {
    var el = $("chkClean");
    return el ? !!el.checked : true;
  }
  function cleanOpts() {
    return {
      fs: node.fs,
      outDir: OUT_DIR,
      days: cleanDays,                    // 传函数：每次清理都按当前设置取值
      skipDirs: ["backup"],
      skipPaths: function () {            // 当前文档的产出目录整个跳过
        var b = curAudioBase();
        return b ? [OUT_DIR + "/" + b] : [];
      }
    };
  }
  function reportClean(r, manual) {
    var hint = $("cleanHint");
    if (!r || !r.ok) {
      dbg("clean", "failed " + (r && r.err ? r.err : ""));
      if (manual) { log("[!] 缓存清理失败" + (r && r.err ? "：" + r.err : "")); }
      return;
    }
    var msg = "删除 " + r.files + " 个文件 / " + r.dirs + " 个空目录，释放 " + window.CacheClean.human(r.bytes);
    if (manual) { log("缓存清理：" + msg + "（保留最近 " + cleanDays() + " 天）"); }
    else { dbg("clean", msg); }
    if (hint) {
      hint.textContent = "上次清理" + (manual ? "" : "（自动）") + "：" +
        window.CacheClean.human(r.bytes) + " · 保留 " + cleanDays() + " 天";
    }
  }
  function runCleanup(manual) {
    if (!node.fs || !window.CacheClean) { return null; }
    if (!manual && !cleanOn()) { return null; }
    var o = cleanOpts();
    var r = null;
    try {
      r = window.CacheClean.clean({ fs: o.fs, outDir: o.outDir, days: o.days,
        skipDirs: o.skipDirs, skipPaths: o.skipPaths });
    } catch (e) { dbg("clean", "err " + e); }
    reportClean(r, !!manual);
    return r;
  }
  function scheduleCleanup() {
    if (!node.fs || !window.CacheClean || CLEAN_TIMER) { return; }
    var o = cleanOpts();
    o.delayMs = 25000;                    // 开场先别抢识别/同步的 IO
    o.intervalMs = 6 * 3600 * 1000;
    o.onDone = function (r) { if (cleanOn()) { reportClean(r, false); } };
    CLEAN_TIMER = window.CacheClean.schedule(o);
  }

  // --- 模型目录（设置页可改；留空 = 默认，且都做多位置探测）---
  // 注意：不能叫 normPath —— 文件后面已有的 normPath() 会 toLowerCase()，重名会被它覆盖
  function toSlashPath(p) {
    var s = String(p == null ? "" : p).replace(/^\s+|\s+$/g, "");
    s = s.split(String.fromCharCode(92)).join("/");   // 反斜杠统一成正斜杠
    return s.replace(/\/+$/, "");
  }
  function exists(p) {
    try { return !!(node.fs && p && node.fs.existsSync(p)); } catch (e) { return false; }
  }
  function dirOf(p) { var i = p.lastIndexOf("/"); return i > 0 ? p.slice(0, i) : p; }
  function firstExisting(list) {
    for (var i = 0; i < list.length; i++) { if (exists(list[i])) { return list[i]; } }
    return "";
  }

  function packInfo(root) {
    var info = {
      root: root || "",
      py: root ? root + "/python/python.exe" : "",
      dll: root ? root + "/asr_engine/crispasr.dll" : "",
      qwen: root ? root + "/models/qwen3-asr-0.6b-q8_0.gguf" : "",
      sv: root ? root + "/models/sensevoice-small-q8_0.gguf" : "",
      spx: root ? root + "/models/spx-aligner/model.json" : ""
    };
    info.okPy = exists(info.py);
    info.okDll = exists(info.dll);
    info.okQwen = exists(info.qwen);
    info.okSv = exists(info.sv);
    info.okSpx = exists(info.spx);
    info.ok = !!(info.okPy && info.okDll && info.okQwen && info.okSv && info.okSpx);
    info.ascii = !/[^\x00-\x7F]/.test(root || "");
    return info;
  }

  function applyModelPaths() {
    PACK_ROOT = currentPackRoot();
    var inf = packInfo(PACK_ROOT);
    GGUF06 = inf.qwen;
    SV_MODEL = inf.sv;
    SPX_ROOT = PACK_ROOT;
    SPX_PY = inf.py;
    SPX_MODEL = inf.okSpx ? PACK_ROOT + "/models/spx-aligner" : "";
    PY = resolvePython();
    return inf;
  }

  function refreshEngineOptions(quiet) {
    var sel = $("selEngine");
    if (sel && sel.value !== "qwen3" && sel.value !== "sensevoice") { sel.value = "qwen3"; }
    return true;
  }

  function probeSpxPort(port, cb) {
    try {
      var xhr = new XMLHttpRequest();
      xhr.open("GET", "http://127.0.0.1:" + port + "/health", true);
      xhr.timeout = 900;
      xhr.onreadystatechange = function () {
        if (xhr.readyState !== 4) { return; }
        if (xhr.status === 200) {
          try { cb(JSON.parse(xhr.responseText)); } catch (e) { cb(null); }
        } else { cb(null); }
      };
      xhr.ontimeout = function () { cb(null); };
      xhr.onerror = function () { cb(null); };
      xhr.send();
    } catch (e) { cb(null); }
  }
  function applySpxBtnState(mode, info) {
    var btn = $("btnWarmSpx");
    if (!btn || !btn.classList) { return; }
    if (mode === "ready") {
      btn.classList.remove("spx-warming"); btn.classList.add("spx-warm-on");
      btn.textContent = "● 对齐已就绪";
      btn.title = "SPX 对齐模型正在后台常驻（" + ((info && info.device) || "ready") + "）。10 分钟无识别自动退出，可直接识别。";
    } else if (mode === "loading") {
      btn.classList.remove("spx-warm-on"); btn.classList.add("spx-warming");
      btn.textContent = "预热中…";
      btn.title = "SPX 对齐模型正在后台加载中，加载完成后本按钮会变成绿色「已就绪」。";
    } else {
      btn.classList.remove("spx-warm-on"); btn.classList.remove("spx-warming");
      btn.textContent = "预热对齐模型";
    }
  }
  function touchSpxOwner() {
    try {
      if (typeof process === "undefined" || !process.pid) { return; }
      var ports = [17893, 17894];
      for (var i = 0; i < ports.length; i++) {
        var x = new XMLHttpRequest();
        x.open("POST", "http://127.0.0.1:" + ports[i] + "/owner", true);
        x.timeout = 1200;
        x.setRequestHeader("Content-Type", "application/json");
        x.send(JSON.stringify({ pid: process.pid }));
      }
    } catch (eT) { }
  }
  function refreshSpxWarmUI() {
    touchSpxOwner();
    var got = { a: null, b: null, n: 0 };
    function done() {
      got.n++;
      if (got.n < 2) { return; }
      var cpuPref = !!(node.fs && $("chkCpu") && $("chkCpu").checked);
      var list = cpuPref ? [got.b, got.a] : [got.a, got.b];
      var pick = null, mode = "off";
      for (var i = 0; i < 2; i++) { if (list[i] && list[i].ready) { pick = list[i]; mode = "ready"; break; } }
      if (mode !== "ready") {
        for (var k = 0; k < 2; k++) { if (list[k] && list[k].loading) { pick = list[k]; mode = "loading"; break; } }
      }
      if (mode === "off" && _spxWarmBusy) { return; }
      applySpxBtnState(mode, pick);
    }
    probeSpxPort(17893, function (d) { got.a = d; done(); });
    probeSpxPort(17894, function (d) { got.b = d; done(); });
  }
  var _spxWarmBusy = false;
  function warmSpxModel() {
    if (_spxWarmBusy) { return; }
    var btn = $("btnWarmSpx");
    var inf = applyModelPaths();
    if (!inf.okPy || !inf.okSpx || !inf.ascii) {
      var msg = "模型包未就绪（或路径含中文），请先在设置里选好模型包目录";
      setStatus(msg, "warn");
      log("[预热 SPX] " + msg + "：" + (inf.root || "(空)"));
      return;
    }
    if (!node.cp) { setStatus("当前环境不支持启动子进程", "warn"); return; }
    _spxWarmBusy = true;
    if (btn) { btn.disabled = true; btn.textContent = "预热中…"; if (btn.classList) { btn.classList.remove("spx-warm-on"); btn.classList.add("spx-warming"); } }
    var cpuOn = !!(node.fs && $("chkCpu") && $("chkCpu").checked);
    var dev = cpuOn ? "cpu" : "auto";
    setStatus("正在预热 SPX 对齐模型（首次约 7 秒）…", "");
    log("[预热 SPX] 正在加载 SPX Aligner 到常驻后台（device=" + dev + "）…");
    var helper = ROOT + "/asr/spx_refine.py";
    var args = ["-X", "utf8", helper, "--warm", "--model", inf.root + "/models/spx-aligner",
                "--device", dev, "--quality", "fast", "--owner-pid", String(typeof process !== "undefined" && process.pid || 0)];
    var outBuf = "", errBuf = "", done = false;
    var child;
    try {
      var warmPy = inf.py;
      try { var wpy = inf.py.replace(/python\.exe$/i, "pythonw.exe"); if (wpy !== inf.py && node.fs && node.fs.existsSync(wpy)) { warmPy = wpy; } } catch (eP) { }
      child = node.cp.spawn(warmPy, args, { windowsHide: true });
    } catch (e) {
      _spxWarmBusy = false;
      if (btn) { btn.disabled = false; btn.textContent = "预热对齐模型"; }
      setStatus("启动预热进程失败：" + e, "bad");
      return;
    }
    var timer = setTimeout(function () {
      if (done) { return; }
      try { child.kill(); } catch (e2) { }
      finish(-9, "预热超时（90秒）");
    }, 90000);
    function finish(code, extraMsg) {
      if (done) { return; }
      done = true;
      clearTimeout(timer);
      _spxWarmBusy = false;
      var okInfo = null;
      var lines = (outBuf || "").split("\n");
      for (var i = lines.length - 1; i >= 0; i--) {
        var t = lines[i].replace(/^\s+|\s+$/g, "");
        if (t.indexOf("{") === 0) { try { okInfo = JSON.parse(t); break; } catch (e3) { } }
      }
      if (btn) { btn.disabled = false; }
      if (okInfo && okInfo.ok) {
        var devLbl = okInfo.device || dev;
        setStatus("SPX 对齐模型已常驻后台（10 分钟无识别自动退出）", "ok");
        log("[预热 SPX] 已就绪：" + devLbl + "（端口 " + okInfo.port + "，10 分钟不用自动退出）");
      } else {
        var why = (okInfo && okInfo.error) || extraMsg || (errBuf || outBuf || ("退出码 " + code)).slice(-200);
        setStatus("SPX 预热失败（详情见日志，可直接识别走兜底）", "warn");
        log("[预热 SPX] 失败：" + why);
      }
      refreshSpxWarmUI(true);
    }
    if (child.stdout) { child.stdout.on("data", function (d) { outBuf += String(d); }); }
    if (child.stderr) { child.stderr.on("data", function (d) { errBuf += String(d); }); }
    child.on("error", function (err) { finish(-1, String(err)); });
    child.on("close", function (code) { finish(code, ""); });
  }

  function checkModels() {
    var inf = applyModelPaths();
    var lines = [
      (inf.root ? "✓ 模型包目录：" + inf.root : "– 尚未接入「语音识别模型包」（请选择目录）"),
      (inf.okPy ? "✓" : "✗") + " 包内 Python：" + inf.py,
      (inf.okDll ? "✓" : "✗") + " 识别引擎 crispasr.dll：" + inf.dll,
      (inf.okQwen ? "✓" : "✗") + " Qwen3-ASR 0.6B Q8：" + inf.qwen,
      (inf.okSv ? "✓" : "✗") + " SenseVoice Small Q8：" + inf.sv,
      (inf.okSpx ? "✓" : "✗") + " SPX Aligner：" + (PACK_ROOT ? PACK_ROOT + "/models/spx-aligner" : "")
    ];
    if (!inf.ascii) {
      lines.push("[!] 模型包路径含中文/非 ASCII 字符，识别引擎打不开模型文件！请把模型包移到纯英文目录（如 C:\\Speech-Model-Pack）再选。");
    }
    log("[模型包检测]\n" + lines.join("\n"));
    var all = inf.ok && inf.ascii;
    var hint = $("modelHint");
    if (hint) {
      hint.textContent = "Qwen3 " + (inf.okQwen ? "✓" : "✗") +
        " · SenseVoice " + (inf.okSv ? "✓" : "✗") +
        " · SPX " + (inf.okSpx ? "✓" : "✗") +
        " · 引擎 " + (inf.okDll && inf.okPy ? "✓" : "✗") + (inf.ascii ? "" : " · 路径含中文!");
      hint.className = "path-hint " + (all ? "ok" : "bad");
    }
    refreshEngineOptions(true);
    setStatus(all ? "模型包齐全，可以识别" : "未接入完整模型包（看日志提示）", all ? "ok" : "warn");
    return all;
  }

  // 用 CEP 的目录选择器挑文件夹（老版本 CEP 没有就提示手填）
  function pickDir(inputId) {
    var el = $(inputId);
    if (!el) { return; }
    var cep = window.cep;
    if (!cep || !cep.fs || typeof cep.fs.showOpenDialogEx !== "function") {
      log("[!] 当前 CEP 版本不支持选择目录，请直接把路径粘贴到输入框");
      return;
    }
    try {
      var start = toSlashPath(el.value || "C:/");
      var r = cep.fs.showOpenDialogEx(false, true, "选择目录", start, ["*"]);
      if (!r || r.err !== 0 || !r.data || !r.data.length) { return; }
      el.value = toSlashPath(r.data[0]);
      saveSettings();
      checkModels();
    } catch (e) {
      log("[!] 选择目录失败：" + (e && e.message ? e.message : e));
    }
  }

  // 播放头不再走 ExtendScript：au_live.py 每 16 ms 把 AU 内存里的播放头写进 out/state.txt，
  // pollLivePlayhead 直接读它（1.2.0 起删掉了 50 ms 一次的 AU_POS，书签条只收视图参数）。
  // 字幕浮窗 1.2.0 已删除：CEP 的透明分层窗口维护成本高，实际用不上。

  // --- 书签条（贴在 marker 标签行上，可点击跳转）---
  // 面板负责算条目和喂播放头，画和点击判定在 overlay/bar.py（Win32 分层窗口 + 纯 GDI）。
  var BAR = { proc: null, on: false, retry: 0, t0: 0, lastItems: "", geo: "" };
  // --- 实时状态（au_live.py 60Hz 发布到 out/state.txt）---
  // 选区、时长从这里读，不再走 JSX（JSX 偶发不回调，会把整条链卡死）。
  // gen = 文档代号：换文档时服务会 +1，面板看到变了就丢掉旧的播放头/时长缓存
  // msig = AU 标记指纹（"条数:哈希"，由 AU_DOC_INFO2 算好）：历史只要动了时间轴，
  // 标记必然跟着动，指纹一变就同步一次。不看窗口、不要求历史面板可见，等长替换也抓得到。
  var LIVE = { st: OUT_DIR + "/state.txt", last: null, gen: -1, swAt: 0,
    msig: null, msigFull: 0, docId: "" };

  function liveRead() {
    if (!node.fs) { return null; }
    var raw = null;
    try { raw = node.fs.readFileSync(LIVE.st, "utf8"); } catch (e) { return null; }
    var o = null;
    try { o = JSON.parse(raw); } catch (e2) { return null; }
    if (!o || !o.t || (Date.now() - o.t) > 3000) { return null; }
    LIVE.last = o;
    return o;
  }

  // 曾经这里有个 liveWriteDocSecs()：把「内存里读到的时长」写进 out/doc.json 给服务当参照。
  // 它和服务的 sync_dur() 构成回路（服务信 doc.json、面板又把服务的读数写回 doc.json），
  // 一旦 doc.json 里留着一份旧文档的时长就再也纠正不过来：实测日志里
  // "dur 17779729 -> 17724049 (edit N)" 紧跟 "dur fix 17724049 -> 17779729 (panel)"
  // 以 30 Hz 对打了几千行。现在 doc.json 只由 JSX（AU_DOC_INFO2 的权威时长）刷新。

  // 「利用 AU 标记进行同步」的统一入口：一小段时间里的连续几步合成一次同步，
  // 免得一次拖拽/一次批处理生成十几个历史步骤时，面板跟着导出十几遍标记。
  var SYNC_TIMER = 0;
  function scheduleSync(ms) {
    if (SYNC_TIMER) { dbg("sync", "schedule-dup"); return; }
    dbg("sync", "schedule ms=" + ms);
    SYNC_TIMER = window.setTimeout(function () {
      SYNC_TIMER = 0;
      try { syncFromDoc({ quiet: true }); } catch (e) { log("[标记同步] " + (e && e.message ? e.message : e)); }
    }, ms || 250);
  }

  // 「同步周期」：多久比对一次 AU 的标记指纹（设置页可改，默认 220 ms）。
  // 改完立刻生效，所以用自调度 setTimeout 而不是 setInterval。
  var DOCPOLL = { t: 0, kick: null, seq: 0 };
  // ExtendScript 通道上一次调用还没回来（AU 正在开文件/弹模态框）时就不再排新的：
  // 排进队列的 AU_SEEK 要等前面几十个调用走完才轮到，用户看到的是“点了半天没反应”。
  var DOCP = { busy: false };
  function syncMs() {
    var el = $("inpSyncMs");
    var v = el ? parseInt(el.value, 10) : NaN;
    if (!isFinite(v)) { v = 220; }
    return Math.max(100, Math.min(2000, v));
  }

  function liveTick() {
    var st = liveRead();
    if (st) {
      // 换了文档：服务已经把旧文档的时长/播放头缓存清掉，面板这边也别再拿旧值去比。
      // 不清的话时长会在 JSX 的新值和内存的旧值之间来回跳几下、指针跟着乱跳。
      if (st.gen != null && Number(st.gen) !== LIVE.gen) {
        var wasKnown = LIVE.gen >= 0;
        LIVE.gen = Number(st.gen);
        LIVE.swAt = Date.now();
        LP.pos = null; LP.hits = 0; LP.jump = Date.now();
        state.ph = null;
        if (wasKnown) { setTimeout(function () { try { loadDoc(); } catch (e) { } }, 150); }
        return;
      }
      // 时长不再从内存读数回填（以前这里把 st.dur 写回 state.dur + doc.json，
      // 和服务的 sync_dur() 对打，见 liveWriteDoc() 上面的注释）。
      // 权威值只有一个来源：JSX 的 AU_DOC_INFO2（docPoll 每 220 ms 一次）。
      // 视图参数单独喂给书签条：早先只在 pollLivePlayhead 里发，而那条路要
      // 「内存里读得到播放头」才往下走 —— 换文档后播放头结构得重新认，
      // 这期间书签条拿不到视图就映射不出点击位置（点哪儿都没反应）。
      // 视图跟播放头解耦：state.txt 里有视图就发。
      if (Number(st.viewB) > Number(st.viewA)) {
        try { barFrame(st); } catch (eBF) { }
      }
    }
  }

  function barNum(id, def, lo, hi) {
    var el = $(id);
    var v = el ? parseInt(el.value, 10) : NaN;
    if (!isFinite(v)) { v = def; }
    return Math.max(lo, Math.min(hi, v));
  }

  // 默认值（2026-11-08 定）：字号 14dip、底板 0%、dy=519 —— 用户在 1.2.0 里现调出来的
  // 位置（真把书签条压在时间轴窗口顶端），「复位」回到这里。换窗口尺寸/DPI 后用上移下移现调。
  var BAR_DEF_DY = 519;
  // dy 不设上下限：不同窗口尺寸 / DPI / AU 布局下要挪多远都行（原先卡在 ±60，
  // 有些布局下条子还没压到时间轴就被拦住了）。输入非法时才退回默认值。
  function barDy(def) {
    var el = $("inpBarDy");
    var v = el ? parseInt(el.value, 10) : NaN;
    if (!isFinite(v)) { v = def; }
    return v;
  }
  function barStyle() {
    var pct = barNum("inpBarAlpha", 0, 0, 100);
    var font = barNum("inpBarFont", 14, 8, 20);
    return { font: font, h: Math.round(font * 2.1), alpha: Math.round(pct * 255 / 100), dy: barDy(BAR_DEF_DY) };
  }

  // 待剪状态（勾了「在 AU 里直接删」的句子也算）：书签条上要画成灰字 + 划线
  function segCutState(s) { return !!(s && s.cut); }

  // id 前缀 s=句子、x=气口，点击时靠它反查列表下标
  function barItems() {
    var out = [];
    (state.segments || []).forEach(function (s, i) {
      out.push({
        id: "s" + i, t0: Number(s.start), t1: Number(s.end),
        kind: s.dup ? "dup" : "seg", text: String(s.text || ""),
        cut: (segCutState(s) ? 1 : 0),
        sel: (state.active === i) ? 1 : 0
      });
    });
    // 1.2.0 起额外条目只有气口（间隙交给 AU 的诊断面板）
    (state.extra || []).forEach(function (e, j) {
      out.push({
        id: "x" + j, t0: Number(e.start), t1: Number(e.end),
        kind: "breath",
        text: "气口 " + (Math.round((Number(e.end) - Number(e.start)) * 100) / 100) + "s",
        cut: (e.cut ? 1 : 0),
        sel: (state.activeX === j) ? 1 : 0
      });
    });
    out.sort(function (a, b) { return a.t0 - b.t0; });
    return out;
  }

  function barPushItems(force) {
    if (!BAR.proc) { return; }
    var list = barItems();
    var key = JSON.stringify(list);
    if (!force && key === BAR.lastItems) { return; }
    BAR.lastItems = key;
    barWrite({ cmd: "items", list: list });
  }

  function barWrite(obj) {
    if (!BAR.proc || !BAR.proc.stdin || BAR.proc.stdin.destroyed) { return false; }
    try { BAR.proc.stdin.write(JSON.stringify(obj) + "\n"); return true; }
    catch (e) { log("[书签条!] 写入失败：" + (e && e.message ? e.message : e)); return false; }
  }

  function barStop() {
    BAR.on = false;
    if (!BAR.proc) { return; }
    barWrite({ cmd: "quit" });
    var p = BAR.proc;
    BAR.proc = null;
    setTimeout(function () {
      try { p.stdin.end(); } catch (e) { }
      try { p.kill(); } catch (e2) { }
    }, 200);
    log("[书签条] 已关闭");
  }


  // 实时状态服务（au_live.py）：单实例，面板负责拉起与重启
  var LIVE_PROC = { proc: null, retry: 0, t0: 0 };
  function liveStart() {
    if (LIVE_PROC.proc) { return true; }
    var py = resolvePython();
    var scr = ROOT + "/overlay/au_live.py";
    if (!node.cp || !exists(py) || !exists(scr)) { return false; }
    var p;
    try { p = node.cp.spawn(py, [scr], { stdio: ["ignore", "ignore", "ignore"], windowsHide: true }); }
    catch (e) { log("[实时] 启动失败：" + (e && e.message ? e.message : e)); return false; }
    LIVE_PROC.proc = p;
    LIVE_PROC.t0 = Date.now();
    p.on("error", function () { if (LIVE_PROC.proc === p) { LIVE_PROC.proc = null; } });
    p.on("exit", function (c) {
      if (LIVE_PROC.proc === p) { LIVE_PROC.proc = null; }
      if (c === 43) { return; }
      if (LIVE_PROC.t0 && (Date.now() - LIVE_PROC.t0) > 10000) { LIVE_PROC.retry = 0; }
      if (LIVE_PROC.retry < 3) {
        LIVE_PROC.retry += 1;
        setTimeout(function () { if (!LIVE_PROC.proc) { liveStart(); } }, 1500);
      }
    });
    return true;
  }

  // 告诉服务「当前是哪个文档、多长」—— 只由 JSX 的 AU_DOC_INFO2 来写（权威值）。
  // docPoll 每拍都调一次（800 ms 节流），服务端 ref_dur() 只认 3 秒内的这份。
  function liveWriteDoc(info) {
    if (!node.fs) { return; }
    if (Date.now() - (liveWriteDoc.at || 0) < 800) { return; }
    liveWriteDoc.at = Date.now();
    try {
      node.fs.writeFileSync(OUT_DIR + "/doc.json", JSON.stringify({
        path: (info && info.path) || "",
        dur: (info && info.duration) || 0,
        sr: (info && info.sampleRate) || state.sr || 48000,
        t: Date.now()
      }));
    } catch (e) { }
  }

  function barStart() {
    var st = barStyle();
    if (BAR.proc) {
      barWrite({ cmd: "style", font: st.font, h: st.h, alpha: st.alpha, dy: st.dy });
      BAR.on = true;
      barPushItems(true);
      return true;
    }
    var py = resolvePython();
    var scr = ROOT + "/overlay/bar.py";
    if (!node.cp) { log("[书签条!] 当前环境没有 Node，书签条不可用"); return false; }
    if (!exists(py)) { log("[书签条!] 找不到 python：" + py); return false; }
    if (!exists(scr)) { log("[书签条!] 找不到 " + scr); return false; }
    var p;
    try {
      p = node.cp.spawn(py, [scr], { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    } catch (e) {
      log("[书签条!] 启动失败：" + (e && e.message ? e.message : e));
      return false;
    }
    p.on("error", function (e) {
      log("[书签条!] 进程错误：" + (e && e.message ? e.message : e));
      if (BAR.proc === p) { BAR.proc = null; BAR.on = false; }
    });
    p.stdout.on("data", function (d) {
      String(d).split("\n").forEach(function (raw) {
        var s = raw.trim();
        if (!s || s.charAt(0) !== "{") { if (s) { log("[书签条] " + s); } return; }
        var o = null;
        try { o = JSON.parse(s); } catch (eJ) { return; }
        if (!o) { return; }
        if (o.click !== undefined && o.click !== null) { barClickAt(Number(o.click)); return; }
        if (o.geo) { BAR.geo = o.geo[0] + "x" + o.geo[1]; return; }
      });
    });
    p.stderr.on("data", function (d) {
      var s = String(d).trim();
      if (s) { log("[书签条!] " + s.slice(0, 400)); }
    });
    p.on("exit", function (c) {
      var unexpected = (BAR.proc === p);
      if (unexpected) { BAR.proc = null; BAR.on = false; }
      log("[书签条] 进程退出（code " + c + "）");
      if (!unexpected) { return; }
      if (c === 43) { log("[书签条] 已有另一个书签条在运行，本面板不再重复启动"); return; }
      if (BAR.t0 && (Date.now() - BAR.t0) > 10000) { BAR.retry = 0; }
      var box = $("chkBar");
      if (box && box.checked && BAR.retry < 3) {
        BAR.retry += 1;
        var n = BAR.retry;
        setTimeout(function () {
          if (BAR.proc) { return; }
          var b2 = $("chkBar");
          if (!b2 || !b2.checked) { return; }
          log("[书签条] 异常退出，自动重启（第 " + n + " 次）");
          barStart();
        }, 1200);
      } else if (box && box.checked) {
        log("[书签条!] 连续异常退出 3 次，已停止自动重启，请取消勾选后重试");
      }
    });
    BAR.proc = p;
    BAR.on = true;
    BAR.t0 = Date.now();
    BAR.lastItems = "";
    barWrite({ cmd: "init", font: st.font, h: st.h, alpha: st.alpha, dy: st.dy, sr: state.sr || 0, dur: state.dur || 0 });
    barPushItems(true);
    log("[书签条] 已启动（字号 " + st.font + "dip，底板 " + Math.round(st.alpha * 100 / 255) + "%）");
    return true;
  }


  // 点书签条：选中对应条目 + 停播 + 跳到点击处
  function barClickAt(t) {
    var list = barItems();
    if (!list.length || !isFinite(t)) { return; }
    var hit = null, best = 1e18;
    list.forEach(function (it) {
      var d = (t >= it.t0 && t <= it.t1) ? -1 : Math.min(Math.abs(t - it.t0), Math.abs(t - it.t1));
      if (d < best) { best = d; hit = it; }
    });
    if (!hit) { return; }
    var idx = parseInt(String(hit.id).slice(1), 10);
    if (String(hit.id).charAt(0) === "s") { state.active = idx; state.activeX = -1; }
    else { state.activeX = idx; state.active = -1; }
    renderList();
    revealActive();
    userPick(t);
    barPushItems(true);
  }

  function barNudgeUI(step) {
    var el = $("inpBarDy");
    var dy = barDy(BAR_DEF_DY) + step;
    if (el) { el.value = String(dy); }
    if (!BAR.proc) { barStart(); }
    else { barWrite({ cmd: "style", dy: dy }); }
    saveSettings();
  }

  function barReset() {
    var el = $("inpBarDy");
    if (el) { el.value = String(BAR_DEF_DY); }
    if (!BAR.proc) { barStart(); }
    else { barWrite({ cmd: "style", dy: BAR_DEF_DY }); }
    saveSettings();
    log("[书签条] 已回到默认位置（dy=" + BAR_DEF_DY + "）");
  }

  // 只喂「视图参数」（视图起点/长度、采样率、总长）——书签条不画播放指示线，不需要播放头时间。
  // 1.2.0 起 frame 里没有 t / playing：那两项一个只写日志、一个根本没人用。
  // 节流到 5 次/秒（书签条要求 0.3 秒内新鲜才信这份视图），视图真变了就立刻发。
  var BARF = { vi: -1, vl: -1, at: 0 };
  function barFrame(lv) {
    if (!BAR.on || !BAR.proc) { return; }
    var now = Date.now();
    var vi = -1, vl = -1;
    if (lv && Number(lv.viewB) > Number(lv.viewA)) {
      vi = Number(lv.viewA);
      vl = Number(lv.viewB) - Number(lv.viewA);
    }
    var same = (vi === BARF.vi && vl === BARF.vl);
    if (same && now - BARF.at < 200) { return; }
    BARF.vi = vi; BARF.vl = vl; BARF.at = now;
    barWrite({ cmd: "frame", sr: state.sr || 0, dur: state.dur || 0,
      vi: (vi < 0 ? null : vi), vl: (vl < 0 ? null : vl) });
  }

  // --- 文档信息 ---
  async function loadDoc() {
    var info = await jsxJSON("AU_DOC_INFO2()");
    if (!info) {
      $("docName").textContent = "（没有打开的文档）";
      $("docDur").textContent = "—";
      $("docMarkers").textContent = "—";
      state.doc = {};
      return null;
    }
    var prevPath = (state.doc && state.doc.path) || "";
    var newPath = info.path || "";
    if (prevPath && newPath && String(prevPath).toLowerCase() !== String(newPath).toLowerCase()) {
      // 换文档了：识别结果 json 属于上一份文档，别把新文档的缓存写进它的文件夹
      state.jsonPath = "";
      state.synced = false;
      state.pool = [];
      state.marksDirty = false;
    }
    state.doc = info;
    try { adoptDocJson(); } catch (eA) { }
    if (info.sampleRate) { state.sr = Number(info.sampleRate); }
    if (info.duration && info.sampleRate) {
      state.dur = Number(info.duration) / Number(info.sampleRate);
      state.durJsxAt = Date.now();
    }
    $("docName").textContent = info.displayName || "—";
    $("docName").title = info.path || "";
    $("docDur").textContent = info.sampleRate ? fmtTime(info.duration / info.sampleRate) : "—";
    $("docMarkers").textContent = (info.markers == null ? "—" : String(info.markers));
    liveWriteDoc(info);
    return info;
  }

  // --- 列表 ---
  // --- 磁盘打标清单同步：列表里的时间戳一变，就重写同名 .markers.csv ---
  // （1.2.0 起不再写 .srt / .vtt：成品音频还要进剪辑软件重新配字幕，这两个格式用不上）
  var SUBS = { timer: 0 };

  function subsBase() {
    if (!state.jsonPath) { return ""; }
    return String(state.jsonPath).replace(/\.json$/i, "");
  }

  // 打标清单的列/时间/转义都在 panel/js/csv.js 里（AUCSV），这里只负责什么时候写盘。
  // 单独成文件是因为 transcribe.py 以前也写一份，两份要逐字节对齐，太难维护。

  function subsPut(path, content) {
    try {
      if (node.fs.existsSync(path) && node.fs.readFileSync(path, "utf8") === content) { return false; }
    } catch (e) { }
    node.fs.writeFileSync(path, content, "utf8");
    return true;
  }

  function subsFlush() {
    SUBS.timer = 0;
    if (SUBS.hold) { return; }             // 调试用的假清单不写盘
    var base = subsBase();
    if (!base || !node.fs) { return; }
    var segs = state.segments || [];
    if (!segs.length) { return; }          // 别用空列表盖掉识别结果
    var t = AUCSV.build(segs, state.extra, sanitize);
    try {
      var n = 0;
      if (subsPut(base + ".markers.csv", t.csv)) { n++; }
      if (n) { log("[打标清单] 已同步 " + base.replace(/^.*[\\\/]/, "") + " 的 .markers.csv"); }
    } catch (e) {
      log("[字幕文件] 写入失败：" + (e && e.message ? e.message : e));
    }
  }

  // 一次裁剪会连着重排好几遍列表，合并成一次写盘
  function subsSync() {
    if (SUBS.timer) { clearTimeout(SUBS.timer); }
    SUBS.timer = setTimeout(subsFlush, 700);
  }

  // --- 列表快照：面板重载 / CEP 崩溃后自动把上次的字幕找回来 ---
  // （识别结果 json 是识别那一刻的快照，裁剪/跟随编辑之后就对不上了，所以要存"当前列表"）
  var SEGST = { timer: 0 };   // 路径按当前音频算：out/<音频名>/segments.json

  function segsDocKey(info) {
    if (!info) { return ""; }
    var p = String(info.path || "").replace(/\\/g, "/");
    return p.toLowerCase();
  }

  function segsSave() {
    if (ZOMBIE) { return; }
    if (!node.fs || !state.segments.length) { return; }
    clearTimeout(SEGST.timer);
    // 路径现在就定下来：800ms 之后如果已经换了文档，docFile() 会指向新文档的文件夹，
    // 上一份文档的列表就写进新文档的快照里了。
    var snapPath = docFile("segments.json");
    SEGST.timer = setTimeout(function () {
      try {
        node.fs.writeFileSync(snapPath, JSON.stringify({
          at: Date.now(),
          doc: segsDocKey(state.doc),
          docName: (state.doc && state.doc.displayName) || "",
          dur: (Number(state.dur || 0) > 2 ? Number(state.dur || 0) : 0),
          sr: Number(state.sr || 0),
          jsonPath: state.jsonPath || "",
          lastAudio: state.lastAudio || "",
          segments: state.segments,
          extra: state.extra || []
        }));
      } catch (e) { }
    }, 800);
  }

  function segsRestore(force) {
    if (!node.fs || (state.segments.length && !force)) { return false; }
    var o = null;
    // 快照在 out/<音频名>/segments.json；音频还没认出来时，在 out/*/segments.json 里挑最新的一份
    // （下面还有 doc/dur 双重校验，挑错了也不会硬套到别的文档上）
    var cands = [];
    try { cands.push(docFile("segments.json")); } catch (e0) { }
    try {
      node.fs.readdirSync(OUT_DIR).forEach(function (nm) {
        if (nm.indexOf(".") >= 0) { return; }
        var p2 = OUT_DIR + "/" + nm + "/segments.json";
        if (node.fs.existsSync(p2)) { cands.push(p2); }
      });
    } catch (e1) { }
    cands = cands.filter(function (p3, i3) { return cands.indexOf(p3) === i3; });
    cands.sort(function (a3, b3) {
      var ma = 0, mb = 0;
      try { ma = node.fs.statSync(a3).mtimeMs; } catch (e) { }
      try { mb = node.fs.statSync(b3).mtimeMs; } catch (e) { }
      return mb - ma;
    });
    for (var ci = 0; ci < cands.length && !o; ci++) {
      try { o = JSON.parse(node.fs.readFileSync(cands[ci], "utf8")); } catch (e) { o = null; }
    }
    if (!o) { return false; }
    if (!o || !(o.segments && o.segments.length)) { return false; }
    var cur = segsDocKey(state.doc);
    if (o.doc && cur && o.doc !== cur) { return false; }
    // 两边时长都得是可信的（>2 秒）才能拿来比对；未知时宁可不恢复，也不要把
    // 一份对齐到别的时长上的列表硬套到当前文档上。
    if (!(Number(o.dur) > 2) || !(Number(state.dur) > 2)) { return false; }
    if (Math.abs(Number(o.dur) - Number(state.dur)) > 0.5) { return false; }
    state.segments = o.segments;
    state.pool = o.segments.slice();
    state.extra = clipExtras(normExtras(o.extra), o.segments);
    state.jsonPath = o.jsonPath || "";
    // 老快照里记的是 out/ 根目录下的 json 路径；那个文件已经搬到 out/<音频名>/ 了，
    // 不存在就按当前音频重新认领，免得字幕文件又写回 out/ 根目录
    try {
      if (state.jsonPath && !node.fs.existsSync(state.jsonPath)) { state.jsonPath = ""; }
      adoptDocJson();
    } catch (eJ) { }
    state.lastAudio = o.lastAudio || state.lastAudio;
    renderList();
    log("已恢复上次的列表：" + o.segments.length + " 句（面板重载前的工作状态）");
    setStatus("已恢复上次的列表（" + o.segments.length + " 句）", "ok");
    return true;
  }

  var EDITING = false;   // 正在行内改名：期间不重建列表，否则输入框会被换掉

  function renderList() {
    if (EDITING) { return; }
    var box = $("segs");
    var cur = document.getElementById("segCursor");
    if (cur && cur.parentNode) { cur.parentNode.removeChild(cur); }   // 保住节点，transition 才不会断
    box.innerHTML = "";
    var nB = state.extra.length;
    $("segCount").textContent = state.segments.length + " 句" + (nB ? " · " + nB + " 气口" : "");
    var rows = [];
    state.segments.forEach(function (seg, i) { rows.push({ k: "seg", i: i, st: seg.start, seg: seg }); });
    state.extra.forEach(function (e, j) { rows.push({ k: e.kind, st: e.start, e: e, j: j }); });
    rows.sort(function (a, b) { return a.st - b.st; });
    if (!rows.length) {
      var d = document.createElement("div");
      d.className = "empty";
      d.textContent = "还没有字幕。先点「识别当前文件」。";
      box.appendChild(d);
      if (cur) { cur.style.opacity = "0"; }
      updateCutButton();
      updateApplyButton();
      updateMarkButtons();
      try { barPushItems(false); } catch (eBar0) { }
      return;
    }
    rows.forEach(function (r) {
      if (r.k === "seg") { box.appendChild(segRow(r.seg, r.i)); }
      else { box.appendChild(extraRow(r.e, r.j)); }
    });
    if (cur) { box.appendChild(cur); }
    placeCursor();
    try { barPushItems(false); } catch (eBar) { }
    updateCutButton();
    updateApplyButton();
    updateMarkButtons();
    subsSync();
    segsSave();
  }

  // 当前行指示器：一条独立的横条，靠 CSS transition 在行与行之间平移。
  function placeCursor() {
    var box = $("segs");
    if (!box) { return; }
    var cur = document.getElementById("segCursor");
    if (!cur) {
      cur = document.createElement("div");
      cur.id = "segCursor";
      cur.className = "seg-cursor";
      box.appendChild(cur);
    }
    var el = box.querySelector(".seg.active");
    if (!el) { cur.style.opacity = "0"; return; }
    cur.style.opacity = "1";
    // 指示器跟着条目的种类换色：标红=红、气口=黄、普通句=蓝
    var tone = "cur-line";
    if (el.classList.contains("dup")) { tone = "cur-dup"; }
    else if (el.classList.contains("breath")) { tone = "cur-breath"; }
    cur.className = "seg-cursor " + tone;
    cur.style.top = el.offsetTop + "px";
    cur.style.height = el.offsetHeight + "px";
  }

  function segRow(seg, i) {
    var row = document.createElement("div");
    row.className = "seg" + (state.active === i ? " active" : "") + (seg.dup ? " dup" : "") + (seg.cut ? " gone" : "");
    var t = document.createElement("div");
    t.className = "t";
    t.textContent = fmtTime(seg.start);
    var badge = document.createElement("span");
    badge.className = "dupbadge";
    badge.textContent = "R";
    badge.title = seg.dup ? "已标红（重复补录）——单击取消" : "未标红 ——单击标红";
    badge.style.display = seg.dup ? "inline-block" : "none";
    badge.addEventListener("click", function (ev) {
      ev.stopPropagation();
      toggleDup(i);
    });
    t.appendChild(badge);
    var x = document.createElement("div");
    x.className = "x";
    x.textContent = seg.text;
    x.title = "[" + fmtTime(seg.start) + " → " + fmtTime(seg.end) + "] " + seg.text +
      "\n单击：选中（不移动播放头）\n双击正文：改这一句的正文（回车确认）\n双击别处：跳到该句" + (seg.dup ? "（重复补录）" : "") + (seg.cut ? "\n已标记为待剪，再点 × 取消" : "");
    var del = document.createElement("div");
    del.className = "del";
    del.textContent = seg.cut ? "\u21ba" : "\u00d7";
    del.title = seg.cut ? "取消（这一句不会被剪掉）" : "标记为待剪（不会立刻剪，点「执行裁剪」才动手）";
    del.addEventListener("click", function (ev) {
      ev.stopPropagation();
      toggleCut(i);
    });
    row.appendChild(t);
    row.appendChild(x);
    row.appendChild(del);
    row.setAttribute("data-si", String(i));
    return row;
  }

  // 1.2.0 起列表里只有「气口」一种额外条目：老快照、老标记里的间隙
  // （kind "gap"，时间轴上叫 [G]/cart）一律丢掉——间隙改由 Audition 的诊断面板处理。
  function normExtras(list) {
    return (list || []).filter(function (x) { return x && x.kind === "breath"; });
  }

  // 相邻且中间没有字幕句的气口合成一条，省地方也更好剪
  function mergeExtras(list, segs) {
    if (!list || !list.length) { return []; }
    var arr = list.slice().sort(function (a, b) { return a.start - b.start; });
    var out = [];
    function segInside(a, b) {
      for (var i = 0; i < segs.length; i++) {
        var s = segs[i];
        if (s.start > a + 1e-4 && s.start < b - 1e-4) { return true; }
        if (s.start <= a + 1e-4 && s.end > a + 1e-4 && s.end < b - 1e-4) { return true; }
      }
      return false;
    }
    arr.forEach(function (e) {
      var last = out[out.length - 1];
      if (last && last.kind === e.kind && !segInside(last.end - 1e-3, e.start + 1e-3)) {
        last.end = Math.max(last.end, e.end);
        if (e.cut) { last.cut = true; }
        return;
      }
      out.push({ start: e.start, end: e.end, kind: e.kind, cut: !!e.cut });
    });
    return out;
  }

  // 规则二：气口不能和字幕叠在一起；叠上了就把气口让出来
  // （字幕可以挤掉它们，反过来不行）。重叠部分直接切掉，剩不到 20 ms 就丢弃；
  // 和语句贴在一起的边再让开 AVOID_S（5 ms），否则书签条上点它会选中旁边的语句。
  var AVOID_S = 0.005;
  function clipExtras(list, segs) {
    if (!list || !list.length) { return []; }
    if (!segs || !segs.length) { return list; }
    var out = [];
    list.forEach(function (e) {
      var parts = [[Number(e.start), Number(e.end)]];
      segs.forEach(function (s) {
        var sa = Number(s.start), sb = Number(s.end);
        if (!(sb > sa)) { return; }
        var next = [];
        parts.forEach(function (p) {
          if (sb <= p[0] + 1e-4 || sa >= p[1] - 1e-4) { next.push(p); return; }
          if (sa > p[0] + 1e-4) { next.push([p[0], Math.min(sa, p[1])]); }
          if (sb < p[1] - 1e-4) { next.push([Math.max(sb, p[0]), p[1]]); }
        });
        parts = next;
      });
      parts.forEach(function (p) {
        // 和语句紧贴的重叠上，书签条上点这段气口时会被相邻语句抢走选中，
        // 所以哪怕只剩 0 距离也让开 5 ms，保证两段之间有一条谁也点不中的缝。
        var a0 = p[0], b0 = p[1];
        segs.forEach(function (s) {
          var sa = Number(s.start), sb = Number(s.end);
          if (Math.abs(a0 - sb) < AVOID_S) { a0 = sb + AVOID_S; }
          if (Math.abs(b0 - sa) < AVOID_S) { b0 = sa - AVOID_S; }
        });
        if (b0 - a0 >= 0.02) {
          out.push({ start: Math.round(a0 * 1000) / 1000, end: Math.round(b0 * 1000) / 1000, kind: e.kind, cut: !!e.cut });
        }
      });
    });
    return out;
  }

  function extraRow(e, j) {
    var dur = Math.max(0, Number(e.end) - Number(e.start));
    var row = document.createElement("div");
    row.className = "seg breath"
      + (state.activeX === j ? " active" : "") + (e.cut ? " gone" : "");
    var t = document.createElement("div");
    t.className = "t";
    t.textContent = fmtTime(e.start);
    var x = document.createElement("div");
    x.className = "x";
    x.textContent = "气口 " + dur.toFixed(2) + "s";
    x.title = "[" + fmtTime(e.start) + " \u2192 " + fmtTime(e.end) + "] "
      + "气口 " + dur.toFixed(2) + "s"
      + "\n\u5355\u51fb\uff1a\u9009\u4e2d\u3001\u4e0d\u79fb\u52a8\u64ad\u653e\u5934\uff1b\u53cc\u51fb\uff1a\u8df3\u5230\u8be5\u5904"
      + (e.cut ? "\n\u5df2\u6807\u8bb0\u4e3a\u5f85\u526a\uff0c\u518d\u70b9 \u00d7 \u53d6\u6d88" : "");
    var del = document.createElement("div");
    del.className = "del";
    del.textContent = e.cut ? "\u21ba" : "\u00d7";
    del.title = e.cut ? "\u53d6\u6d88\uff08\u4e0d\u526a\u8fd9\u4e00\u5904\uff09" : "\u6807\u8bb0\u4e3a\u5f85\u526a";
    del.addEventListener("click", function (ev) {
      ev.stopPropagation();
      toggleCutExtra(j);
    });
    row.appendChild(t);
    row.appendChild(x);
    row.appendChild(del);
    row.setAttribute("data-xi", String(j));
    return row;
  }

  // 一键把所有重复句（标红 / [R]）标记为待剪（再点一次全部取消）
  function markAllDup() {
    var list = (state.segments || []).filter(function (s) { return s.dup; });
    if (!list.length) { setStatus("没有重复句", "warn"); return; }
    var allCut = list.every(function (s) { return s.cut; });
    list.forEach(function (s) { s.cut = !allCut; });
    state.active = -1;
    state.activeX = -1;
    renderList();
    if (allCut) { setStatus("已取消 " + list.length + " 句重复句", "ok"); }
    else { setStatus("已把 " + list.length + " 句重复句标为待剪，点「执行裁剪」剪掉", "warn"); }
  }

  // 一键把所有气口标记为待剪（再点一次全部取消）
  function markAllExtras() {
    var name = "气口";
    var list = state.extra || [];
    if (!list.length) { setStatus("没有" + name, "warn"); return; }
    var allCut = list.every(function (x) { return x.cut; });
    list.forEach(function (x) { x.cut = !allCut; });
    state.active = -1;
    state.activeX = -1;
    renderList();
    if (allCut) { setStatus("已取消 " + list.length + " 处" + name, "ok"); }
    else { setStatus("已把 " + list.length + " 处" + name + "标为待剪，点「执行裁剪」剪掉", "warn"); }
  }

  // 列表头上的两个「全选」：重复句（标红）与气口。有得选才亮，全选过就变成「取消」
  function updateMarkButtons() {
    var groups = [
      { id: "btnMarkD", name: "重复句", list: (state.segments || []).filter(function (s) { return s.dup; }) },
      { id: "btnMarkB", name: "气口", list: (state.extra || []).filter(function (x) { return x.kind === "breath"; }) }
    ];
    groups.forEach(function (g) {
      var b = $(g.id);
      if (!b) { return; }
      if (!g.list.length) { b.textContent = "全选" + g.name; b.disabled = true; return; }
      b.disabled = false;
      var allCut = g.list.every(function (x) { return x.cut; });
      b.textContent = (allCut ? "取消" + g.name + " (" : "全选" + g.name + " (") + g.list.length + ")";
    });
  }

  function toggleCutExtra(j) {
    var e = state.extra[j];
    if (!e) { return; }
    e.cut = !e.cut;
    state.active = -1;
    state.activeX = j;
    renderList();
    var n = cutPendingCount();
    if (n) { setStatus("\u5df2\u9009 " + n + " \u5904\u5f85\u526a\u3002\u70b9\u300c\u6267\u884c\u88c1\u526a\u300d\u4e00\u6b21\u6027\u526a\u6389\u3002", "warn"); }
    else { setStatus("\u5df2\u53d6\u6d88\u9009\u62e9", "ok"); }
  }

  // 设置页：盖住整个面板，返回后回到主界面
  function toggleSettings(show) {
    var pg = $("pageSettings");
    if (!pg) { return; }
    pg.classList.toggle("on", !!show);
    if (show) {
      var first = pg.querySelector("input, select");
      if (first && first.focus) { try { first.focus(); } catch (e) { } }
    }
  }

  // 列表里单击只是「选中」（不移动播放头）；选中的这一条在播放头没动之前一直保持，
  // 不然下一帧自动跟随又会按播放头把高亮改回原地。双击才跳。
  function pickRow(idx, xIdx) {
    stopForUser("单击选中");
    state.active = (idx == null ? -1 : idx);
    state.activeX = (xIdx == null ? -1 : xIdx);
    state.pick = { t: (state.ph == null ? null : Number(state.ph)), at: Date.now() };
    SELHOLD.key = null;         // 手动选中立刻生效，别被之前的候选拖住
    renderList();
    keepActiveCentered();
  }

  // 行的单击/双击：renderList() 会重建整张列表，原生 dblclick 常常因为两次点击落在
  // 不同节点上而不触发，所以自己按「同一行 350 ms 内点两下」判定双击。
  var LASTC = { key: null, at: 0 };
  // 选中状态要有「稳定持续」才真正切换：播放头在语句边界/气口缝附近抖动 1–2 帧时，
  // 高亮会在两句之间（或句子与空白之间）闪一下。这里把短于 SELHOLD_MS 的候选丢掉。
  var SELHOLD_MS = 140;
  var SELHOLD = { key: null, at: 0 };
  // 行的按下事件用「容器委托 + mousedown」：单击后 renderList() 会把行整个换掉，
  // 第二下 click 会因为按下/抬起落在不同节点上而被浏览器吞掉，双击就永远不触发。
  // mousedown 每次都在当下那个节点上派发，所以拿它来判定「同一行 350 ms 内按两下」。
  function onListDown(ev) {
    if (ev.button !== 0) { return; }
    var box = $("segs");
    var el = ev.target;
    while (el && el !== box && !(el.classList && el.classList.contains("seg"))) { el = el.parentNode; }
    if (!el || el === box) { return; }
    var ti = el.getAttribute("data-si");
    var tx = el.getAttribute("data-xi");
    var idx = (ti == null ? null : Number(ti));
    var xIdx = (tx == null ? null : Number(tx));
    if (idx == null && xIdx == null) { return; }
    // 行尾的 × / R 小按钮自己处理，别顺手改选中
    var tgt = ev.target;
    if (tgt && tgt.classList && (tgt.classList.contains("del") || tgt.classList.contains("dupbadge"))) { return; }
    var inText = false;
    try { inText = !!(ev.target.closest && ev.target.closest(".x")); } catch (eT) { }
    rowClick((idx == null ? "x" + xIdx : "s" + idx), idx, xIdx, inText);
  }
  function rowClick(key, idx, xIdx, inText) {
    var now = Date.now();
    if (LASTC.key === key && (now - LASTC.at) < 350) {
      LASTC.key = null; LASTC.at = 0;
      if (idx != null && inText) { startRename(idx); return; }   // 双击正文 = 改名
      jumpRow(idx, xIdx);
      return;
    }
    LASTC.key = key; LASTC.at = now;
    pickRow(idx, xIdx);
  }

  // 双击才跳：跳完就不用再锁定手选了，交给跟随逻辑
  function jumpRow(idx, xIdx) {
    state.pick = null;
    var target = null;
    if (idx != null && state.segments[idx]) { target = state.segments[idx]; }
    else if (xIdx != null && (state.extra || [])[xIdx]) { target = state.extra[xIdx]; }
    if (!target) { return; }
    if (idx != null) { state.active = idx; state.activeX = -1; }
    else { state.active = -1; state.activeX = xIdx; }
    SELHOLD.key = null;         // 双击跳转是明确的选中，立刻生效
    renderList();
    userJump(target);
  }

  // 双击正文 = 行内改名（1.2.8）：确认后走和换标红同一条实时路径——35079 删掉这一条标记、
  // 原地按同样的起点/长度补一条新名字的，不用整份重写。
  function startRename(i) {
    if (EDITING) { return; }
    var seg = state.segments[i];
    if (!seg) { return; }
    var row = null;
    try { row = document.querySelector('.seg[data-si="' + i + '"]'); } catch (eR) { }
    if (!row) { return; }
    var x = row.querySelector(".x");
    if (!x) { return; }
    EDITING = true;
    var old = seg.text;
    var inp = document.createElement("input");
    inp.type = "text";
    inp.className = "rename";
    inp.value = old;
    x.textContent = "";
    x.appendChild(inp);
    setTimeout(function () { try { inp.focus(); inp.select(); } catch (eF) { } }, 0);
    var done = false;
    function finish(commit) {
      if (done) { return; }
      done = true;
      EDITING = false;
      var v = commit ? sanitize(inp.value) : old;
      if (!commit || !v || v === old) { renderList(); return; }
      seg.text = v;
      renderList();
      setStatus("已改正文，正在写回 AU…", "warn");
      replaceOneMarker(seg).then(function (ok) {
        if (ok) { setStatus("已改正文并写回 AU：" + v, "ok"); }
        else {
          state.marksDirty = true;
          scheduleAutoApply(300);
          setStatus("改好了，但没能实时写回，正在整份重写…", "warn");
        }
      });
    }
    inp.addEventListener("mousedown", function (ev) { ev.stopPropagation(); });
    inp.addEventListener("click", function (ev) { ev.stopPropagation(); });
    inp.addEventListener("keydown", function (ev) {
      if (ev.key === "Enter") { ev.preventDefault(); ev.stopPropagation(); finish(true); }
      else if (ev.key === "Escape") { ev.preventDefault(); ev.stopPropagation(); finish(false); }
      else { ev.stopPropagation(); }
    });
    inp.addEventListener("blur", function () { finish(true); });
  }

  // 播放头落在哪一句，就把列表高亮到哪一句；落进「气口」就取消选中。
  // 气口不是字幕，之前走到那里还高亮着上一句，看起来像被它抢走了选中。
  // 落在两条之间的空白处（没被标成气口）仍沿用「前面最近的一句」。
  function followPlayhead(t) {
    if (!state.segments.length && !(state.extra || []).length) { return; }
    // 刚单击选中了某一条：播放头没动就一直保持，被拖动/播放/跳转后才恢复自动跟随
    if (state.pick) {
      // pick.t == null：单击那一瞬间还没读到播放头（换文档、刚重载面板时 state.ph 就是 null），
      // 这种锁定没有参照点、永远放不掉 —— 之后播放头一路往前走，列表也不再跟随（实测踩过）。
      // 所以没有参照点的锁定直接解掉，交给自动跟随。
      if (state.pick.t == null) { state.pick = null; }
      else if (Math.abs(t - state.pick.t) < 0.15) { return; }
      else { state.pick = null; }
    }
    var inSeg = -1, prevSeg = -1, prevStart = -1e9;
    state.segments.forEach(function (s, i) {
      if (t >= s.start - 1e-3 && t < s.end) { inSeg = i; }
      else if (s.start <= t + 1e-3 && s.start > prevStart) { prevSeg = i; prevStart = s.start; }
    });
    var inX = -1;
    (state.extra || []).forEach(function (x, j) {
      // 两头各放宽 6 ms：气口和语句之间故意留的那 5 ms 缝也算在它里面，
      // 否则播放经过那条缝时会闪一下「还没选中」再闪回来。
      if (t >= Number(x.start) - 0.006 && t < Number(x.end) + 0.006) { inX = j; }
    });
    var k = "none", idx = -1;
    if (inSeg >= 0) { k = "s"; idx = inSeg; }            // 句子里：选中这一句
    else if (inX >= 0) {
      // 气口也照常选中（用户要求：跟随播放不再区分句子和气口）。
      // 以前路过气口是「取消选中」，列表会闪一下空白、也不滚动到那一条。
      k = "x"; idx = inX;
    }
    else if (prevSeg >= 0) { k = "s"; idx = prevSeg; }    // 普通空白：前面最近的一句

    // 候选状态要先「稳定持续」SELHOLD_MS 才真正切过去：
    // 播放头在语句边界、气口缝、空白处抖动 1–2 帧时，高亮不会跟着闪。
    var wantKey = (k === "s") ? ("s" + idx) : ((k === "x") ? ("x" + idx) : "none");
    var curKey = (state.activeX >= 0) ? ("x" + state.activeX)
               : (state.active >= 0 ? ("s" + state.active) : "none");
    if (wantKey === curKey) { SELHOLD.key = null; return; }
    var nowS = Date.now();
    if (SELHOLD.key !== wantKey) { SELHOLD.key = wantKey; SELHOLD.at = nowS; return; }
    if ((nowS - SELHOLD.at) < SELHOLD_MS) { return; }
    SELHOLD.key = null;

    state.active = (k === "s") ? idx : -1;
    state.activeX = (k === "x") ? idx : -1;
    renderList();
    if (k !== "none") { keepActiveCentered(); }
  }

  // 让当前条目始终停在列表中间：只有"偏出中带"时才滚动，避免每 700ms 抖一次。
  // 持续、匀速地跟踪选中行：不再"攒够偏差→播一段动画"，而是每帧按比例把
  // 行心往容器中心挪一点点，视觉上就是一直平滑地跟着走。
  var _scrollRaf = null;
  var _scrollLast = 0;

  function scrollDuration() {
    var el = document.getElementById("inpScroll");
    var v = el ? Number(el.value) : 420;
    if (!isFinite(v) || v <= 0) { v = 420; }
    if (v < 80) { v = 80; }
    if (v > 1500) { v = 1500; }
    return v;
  }

  // --- 播放头：直接读 AU 里播放指示器的采样点位置 ---
  // au_live 每 16ms 把 pos（采样点）写进 out/state.txt；AU 内部按约 128ms 一"档"
  // 更新这个值，所以：
  //   · 每次 pos 变化 = 在播放；用最近一次变化的时间做 ≤0.14s 的插值，画面不会一格一格跳；
  //   · 连续 260ms 没有变化 = 已暂停；高亮钉在最后的真实位置，不再按 1x 一路外推
  //     （外推越过句界才是"暂停后选中来回跳"的根源）。
  var LP = { pos: null, at: 0, chg: 0, fresh: 0, hits: 0, lastChg: 0, jump: 0, disp: null,
             mono: null, monoAt: 0, raw: null };

  function pollLivePlayhead() {
    var now = Date.now();
    if (now - LP.at < 20) { return; }
    // 刚换文档：state.txt 里可能还是上一个文档的播放头（服务清缓存要几十毫秒），
    // 这段时间先不动播放头/高亮，等 loadDoc 拿到新文档再接着跟。
    if (LIVE.swAt && (now - LIVE.swAt) < 900) { LP.fresh = 0; return; }
    LP.at = now;
    var lv = liveRead();
    if (!lv || lv.pos === null || lv.pos === undefined || !(lv.dur > 0)) { LP.fresh = 0; return; }
    var sr = Number(lv.sr) || Number(state.sr) || 48000;
    var t = Number(lv.pos) / sr;
    if (!(t >= 0) || (state.dur > 0 && t > state.dur + 0.05)) { LP.fresh = 0; return; }
    var tRaw = t;                                   // 内存原始值（判播放用）
    LP.fresh = now;
    // 刚点过跳转：AU 真移动播放头之前（先 sleep 80ms，再过一次 ExtendScript），
    // 状态栏和脚本都还是旧值，别拿旧位置把刚画好的红线/高亮拽回去。
    if (OPT.t != null) {
      // 900ms 太短：AU 内存里的播放头记录要等它自己刷新才跟上（1.2.0 起没有 AU_POS 兜底了），
      // 内存一旦读数接近目标就立刻放手；用户再点别处时 OPT 会被新的跳转覆盖。
      if ((now - OPT.at) > 4000 || Math.abs(t - OPT.t) < 0.05) { OPT.t = null; }
      else { t = OPT.t; }
    }
    // 播放中不接受单帧回退：内存里总有几份停在「本次播放起点 / 上次跳转位置」的旧副本，
    // 偶尔被读到一次就会让高亮和书签条红线往回跳一格再跳回来。真跳转（一步 >0.6 秒，
    // 或者停在后面超过 0.3 秒）照常接受。
    if (state.playing) {
      if (LP.mono == null || t > LP.mono) { LP.mono = t; LP.monoAt = now; }
      else if (t < LP.mono - 0.02) {
        if ((now - LP.monoAt) > 300 || (LP.mono - t) >= 0.6) { LP.mono = t; LP.monoAt = now; }
        else { t = LP.mono; }
      }
    } else {
      LP.mono = null;
    }
    if (LP.pos == null || Math.abs(t - LP.pos) > 0.004) {
      if (LP.pos != null) {
        // 「在不在播放」只看内存原始值（tRaw）的推进，不看 t：
        // 暂停后 t 会在「内存值 / 脚本真值」之间切换，用 t 判会把这种切换当成开播，
        // 于是又切回内存值……来回跳。
        var dr = (LP.raw == null) ? 0 : (tRaw - LP.raw);
        LP.dr = dr;
        if (dr > 0.015 && dr < 0.5) {
          LP.hits = (LP.lastChg && (now - LP.lastChg) < 400) ? (LP.hits + 1) : 1;
          if (!state.playing && LP.hits >= 2) {
            state.playing = true;
            state.stall = 0;
            startScrollLoop();
          }
        } else {
          LP.hits = 0;
          if (Math.abs(dr) > 0.35) { LP.jump = now; }   // 手动跳转/拖动，不是播放
        }
        LP.lastChg = now;
        LP.raw = tRaw;
      }
      LP.chg = now;
      LP.pos = t;
      if (!state.playing && now - LP.jump < 600) { revealActive(); }
    } else if (state.playing && (now - LP.chg) > 260) {
      state.playing = false;                          // 播放头停住了 = 已暂停
      state.stall = 0;
    }
    // 选中哪一条只看播放指示器位置，与播放/暂停无关。
    // 必须每帧都跑：SELHOLD 的 140ms 计时靠它推进，否则暂停时位置不动，
    // 候选只在变化那一帧登记一次、永远落不了地（表现为停止播放时不高亮任何行）。
    followPlayhead(t);
    // 书签条的红色播放指示条：始终按精确位置驱动（播放时最多往前补 0.07s，画面才不卡格）
    var ft = t;
    if (state.playing) { ft = t + Math.min(0.022, (now - LP.chg) / 1000); }
    if (state.dur && ft > state.dur) { ft = state.dur; }
    // 播放中线条只能往前：AU 内存里偶尔会有一份落后一格的副本被读到，
    // 插值也会在下一帧真值到来时最多回缩 20ms，这两种都会让红线"抖一下"。
    // 真跳转（拖动/点波形）回退幅度大，照常接受。
    if (state.playing && LP.disp != null && ft < LP.disp && (LP.disp - ft) < 0.35) { ft = LP.disp; }
    LP.disp = state.playing ? ft : null;
    // 跟随诊断：5 秒一行，播放不动时能直接看出卡在哪（play / 播放头 / 状态机 / 锁定）。
    if (now - (LP.dbgAt || 0) > 5000) {
      LP.dbgAt = now;
      dbg("follow", "play=" + (state.playing ? 1 : 0) + " lp=" + t.toFixed(2) +
        " dr=" + Number(LP.dr || 0).toFixed(3) + " hits=" + LP.hits +
        " act=" + state.active + " ax=" + state.activeX +
        " pick=" + (state.pick ? (state.pick.t == null ? "null" : "set") : "-") +
        " opt=" + (OPT.t == null ? "-" : OPT.t.toFixed(2)) + " dur=" + Number(state.dur || 0).toFixed(2));
    }
    barFrame(lv);
    if (state.ph == null) { state.ph = t; state.phAt = now; }
  }

  // 跳转的即时反馈：先把界面按目标时间画出来，等 AU 真的动了再以真值为准。
  var OPT = { t: null, at: 0 };
  function optSeek(sec) {
    var t = Number(sec);
    if (!isFinite(t) || t < 0) { return; }
    if (state.dur && t > state.dur) { t = state.dur; }
    state.pick = null;          // 明确的一次跳转：解掉单击选中的锁定，恢复自动跟随
    SELHOLD.key = null;         // 跳转后的选中立刻生效，不受抖动阈值影响
    OPT.t = t;
    OPT.at = Date.now();
    LP.pos = t;
    LP.chg = OPT.at;
    LP.jump = OPT.at;
    LP.hits = 0;
    state.ph = t;
    state.phAt = OPT.at;
    followPlayhead(t);
    barFrame(liveRead());
  }

  function scrollTick(t) {
    // 面板被挡住/最小化时不跟随：CEP 里 rAF 不一定真停（还照旧 60 次/秒算布局），
    // 这时候滚动和插值全是白算。300 ms 后再来看一眼。
    if (document.hidden) {
      _scrollRaf = setTimeout(function () { _scrollRaf = null; _scrollLast = 0; startScrollLoop(); }, 300);
      return;
    }
    var dt = _scrollLast ? Math.min(80, t - _scrollLast) : 16;
    _scrollLast = t;
    // 只在播放时接管滚动：暂停后立刻放手，用户想滚到哪就停在哪
    pollLivePlayhead();
    if (!state.playing) { _scrollRaf = requestAnimationFrame(scrollTick); return; }
    if (LP.fresh && Date.now() - LP.fresh < 300 && LP.pos != null) {
      // 有实时播放头：最多按一个更新档（<=0.14s）插值，绝不无限外推
      var tt = LP.pos;
      if (state.playing) { tt = LP.pos + Math.min(0.030, (Date.now() - LP.chg) / 1000); }
      if (state.dur && tt > state.dur) { tt = state.dur; }
      followPlayhead(tt);
    } else if (state.ph != null && state.phAt) {
      // 兜底（au_live 没在跑）：仍然按 1x 外推，但只外推 0.25 秒，
      // 免得暂停以后预测值一路往前跑、越过句界又跳回来。
      var pred = state.ph + Math.min(0.25, (Date.now() - state.phAt) / 1000);
      if (state.dur && pred > state.dur) { pred = state.dur; }
      followPlayhead(pred);
    }
    var box = document.querySelector("#segs");
    var el = box ? box.querySelector(".seg.active") : null;
    if (box && el) {
      var boxRect = box.getBoundingClientRect();
      var rowRect = el.getBoundingClientRect();
      var off = (rowRect.top + rowRect.height / 2) - (boxRect.top + boxRect.height / 2);
      if (Math.abs(off) > 0.4) {
        // 指数逼近：tau 由"滚动时长"推导，越小越跟手
        var tau = Math.max(50, scrollDuration() / 3);
        var k = 1 - Math.exp(-dt / tau);
        var step = off * k;
        // 限速，避免跳转后一下子窜过去（约 1200 px/s）
        var cap = 1.2 * dt;
        if (step > cap) { step = cap; }
        if (step < -cap) { step = -cap; }
        box.scrollTop = box.scrollTop + step;
      }
    }
    _scrollRaf = requestAnimationFrame(scrollTick);
  }

  function startScrollLoop() {
    if (_scrollRaf) { return; }
    _scrollLast = 0;
    _scrollRaf = requestAnimationFrame(scrollTick);
  }

  function keepActiveCentered() {
    startScrollLoop();
  }

  // 暂停状态下"露出来"用：只有当选中行整个在可视区外才瞬移一下，不做平滑跟踪
  function revealActive() {
    var box = document.querySelector("#segs");
    var el = box ? box.querySelector(".seg.active") : null;
    if (!box || !el) { return; }
    var b = box.getBoundingClientRect();
    var r = el.getBoundingClientRect();
    if (r.top >= b.top && r.bottom <= b.bottom) { return; }
    if (r.top < b.top) { box.scrollTop = box.scrollTop + (r.top - b.top) - 8; }
    else { box.scrollTop = box.scrollTop + (r.bottom - b.bottom) + 8; }
  }

  // AU 的脚本层没有 isPlaying，只能靠"播放头有没有在走"推断播放状态。
  function notePlayhead(t) {
    var now = Date.now();
    if (LP.fresh && now - LP.fresh < 400) {
      // 播放状态由 out/state.txt 里的实时播放头判定，这里的慢采样只当时钟用
      state.ph = t;
      state.phAt = now;
      return;
    }
    if (state.holdUntil && now < state.holdUntil) {
      // 刚手动跳转/暂停过，播放头位移是跳转造成的，别误判成"在播放"
      state.ph = t;
      state.phAt = now;
      return;
    }
    if (state.ph != null) {
      var dt = (now - state.phAt) / 1000;
      var d = t - state.ph;
      if (dt > 0.05) {
        if (d > 0.2 && d < 3.0) { state.playing = true; state.stall = 0; }
        else if (Math.abs(d) < 0.02) {
          state.stall++;
          if (state.stall >= 2) { state.playing = false; }
        } else { state.stall = 0; }
      }
    }
    state.ph = t;
    state.phAt = now;
  }

  // 空格 = 播放/暂停切换（panel 有焦点时 AU 收不到按键，得自己做）
  function toggleTransport() {
    // 让脚本侧自己判断当前是播是停：play()/pause() 在 Audition 里是同一个开关，
    // 面板这边靠采样推断的状态一旦偏一拍，按空格就会"该停的时候反而开播"。
    jsx("AU_TOGGLE()").then(function (r) {
      if (String(r).indexOf("ERR") === 0) { setStatus("播放控制失败：" + r, "err"); return; }
      state.playing = String(r).indexOf("OK play") === 0;
      state.stall = 0;
      state.holdUntil = state.playing ? 0 : Date.now() + 800;
      log("[transport] " + (state.playing ? "播放" : "暂停") + " · " + r);
    });
  }

  async function jumpTo(seg, play) {
    // 只跳不播时先按目标位置画上；要接着播就别抢——否则会把自己钉在起点最多 900ms
    if (!play) { optSeek(seg.start); }
    state.holdUntil = Date.now() + 1500;
    state.stall = 0;
    var r = await jsx('AU_SEEK_MARKER("' + String(seg.start) + '")');
    if (r.indexOf("ERR") === 0) { setStatus("跳转失败：" + r, "err"); return; }
    var note = "定位 " + fmtTime(seg.start) + " · " + seg.text + "（" + r + "）";
    if (play) {
      var p = await jsx("AU_PLAY()");
      if (p.indexOf("ERR") === 0) { log("[!] 播放失败：" + p); }
      else { state.playing = true; state.stall = 0; note += "（播放中）"; }
    }
    setStatus(note, "ok");
  }

  // 用户在列表里主动挑了一条：立刻停播（免得自动滚动跟他抢），再跳指针
  async function stopForUser(why) {
    if (!state.playing) { return; }
    state.playing = false;
    state.stall = 0;
    try {
      var r = await jsx("AU_PAUSE()");
      log("[transport] 暂停（" + (why || "手动选取") + "）· " + r);
    } catch (e) { }
  }

  async function userPick(sec) {
    await stopForUser("手动选取");
    await seek(sec);
  }

  async function userJump(seg) {
    await stopForUser("键盘逐句");
    await jumpTo(seg, false);
    revealActive();
  }

  async function seek(sec) {
    optSeek(sec);                          // 先按目标位置画上，别等 AU 那 80~300ms
    state.holdUntil = Date.now() + 1500;   // 跳转会让播放头瞬移，别误判成播放
    state.stall = 0;
    await sleep(80);                       // 刚从播放/暂停状态过来时，先让 transport 停稳
    var r = await jsx('AU_SEEK("' + String(sec) + '")');
    if (r.indexOf("ERR") === 0) {
      // 一次没落住（AU 只移动了半透明的"预览"指针）就再试一次
      await sleep(220);
      var r2 = await jsx('AU_SEEK("' + String(sec) + '")');
      if (r2.indexOf("ERR") === 0) { setStatus("跳转失败：" + r2, "err"); }
      else { setStatus("已跳到 " + fmtTime(sec) + "（" + r2 + "）", "ok"); }
      return;
    }
    setStatus("已跳到 " + fmtTime(sec) + "（" + r + "）", "ok");
  }

  // --- ASR ---
  function sanitize(text) {
    return String(text || "").replace(/[\r\n\t]+/g, " ").replace(/\s+/g, " ").trim();
  }


  // ---- AI 纠错（DeepSeek） ----
  function aiConfig() {
    var base = $("inpApiBase") ? String($("inpApiBase").value || "").trim() : "";
    var model = $("inpApiModel") ? String($("inpApiModel").value || "").trim() : "";
    var key = $("inpApiKey") ? String($("inpApiKey").value || "").trim() : "";
    var batch = $("inpAiBatch") ? Number($("inpAiBatch").value) : 40;
    if (!isFinite(batch) || batch < 10) { batch = 40; }
    if (batch > 80) { batch = 80; }
    return { base: base || "https://api.deepseek.com", model: model || "deepseek-chat", key: key, batch: batch };
  }

  // AI 纠错要靠「标准文稿」逐字对比找错字、查重复补录：没填文稿时按钮直接置灰，
  // 免得点了才弹一句「先填文稿」。（填了但文件不存在仍然能点，运行时会提示找不到文稿）
  function scriptPathValue() {
    try { return String(($("inpScript") || {}).value || "").trim(); } catch (e) { return ""; }
  }
  function updateAIButton() {
    var b = $("btnAI");
    if (!b) { return; }
    var has = !!scriptPathValue();
    b.disabled = (!has) || !!state.busy;
    b.title = has
      ? "把时间戳+标准文稿交给 DeepSeek，纠正错字并标出错误录制（重复补录）"
      : "先在上面「标准文稿」里填一份 .docx/.txt —— AI 纠错要靠它逐字对比找错字";
  }

  async function aiReview() {
    if (state.busy) { return; }
    if (!scriptPathValue()) { setStatus("先填「标准文稿」（.docx/.txt），AI 纠错要靠它对比找错字", "warn"); return; }
    if (!state.segments.length) { setStatus("先识别，再 AI 纠错", "warn"); return; }
    if ($("chkAI") && !$("chkAI").checked) { setStatus("设置页里已关闭 AI 纠错", "warn"); return; }
    var cfg = aiConfig();
    if (!cfg.key) { setStatus("先在设置页填 API Key", "err"); toggleSettings(true); return; }

    state.busy = true;
    var btn = $("btnAI");
    if (btn) { btn.disabled = true; }
    try {
      setStatus("AI 纠错中…", "busy");
      var inPath = docFile("ai_in.json");
      var cfgPath = OUT_DIR + "/ai.json";          // 只是把设置里的 key 摊成 json 给 python 看，算缓存
      var outPath = docFile("ai_out.json");
      try { if (node.fs.existsSync(outPath)) { node.fs.unlinkSync(outPath); } } catch (e) { }

      var payload = state.segments.map(function (s, i) {
        return {
          i: i, start: Number(s.start), end: Number(s.end), text: sanitize(s.text),
          dup: !!s.dup, dup_of: (typeof s.dup_of === "number" ? s.dup_of : -1)
        };
      });
      node.fs.writeFileSync(inPath, JSON.stringify(payload, null, 1), "utf8");
      node.fs.writeFileSync(cfgPath, JSON.stringify({ base: cfg.base, model: cfg.model, key: cfg.key }, null, 1), "utf8");

      var scriptPath = "";
      try { scriptPath = String(($("inpScript") || {}).value || "").trim(); } catch (e2) { }
      var args = [ASR_DIR + "/ai_review.py", "--lines", inPath, "--config", cfgPath, "--out", outPath,
        "--batch", String(cfg.batch)];
      if (scriptPath && node.fs.existsSync(scriptPath)) { args.push("--script", scriptPath); }
      else if (scriptPath) { log("[!] 找不到标准文稿：" + scriptPath + "，只做纠错与查重"); }

      var code = await runPy(args, function (ln) { log("[ai] " + ln); });
      if (code !== 0 || !node.fs.existsSync(outPath)) {
        setStatus("AI 纠错失败（exit " + code + "），看日志", "err");
        return;
      }
      var res = JSON.parse(node.fs.readFileSync(outPath, "utf8"));
      var items = res.items || [];
      var nText = 0, nDup = 0;
      // AI 只负责"这两行是不是同一句录两遍"，方向由 asr/ai_review.py 按时间先后定；
      // 所以这里的 dup 要双向应用（true 置蓝、false 取消蓝），不是只加不减。
      items.forEach(function (it) {
        var s = state.segments[it.i];
        if (!s) { return; }
        var t = sanitize(it.text || "");
        if (t && t !== sanitize(s.text)) { s.text = t; nText++; }
        var d = !!it.dup;
        if (d !== !!s.dup) {
          if (d) { nDup++; } else { nDup--; }
          s.dup = d;
        }
        s.ai = it.reason || s.ai || "";
      });
      // 只有真的改了字/改了标红才需要写回；AI 跑完一句都没改动时按钮保持灰
      if (nText || nDup) { state.marksDirty = true; }
      renderList();
      updateApplyButton();
      if (nText || nDup) { scheduleAutoApply(); }
      var note = "AI 纠错：改字 " + nText + " 句"
        + (nDup > 0 ? "，新标重复 " + nDup + " 句" : (nDup < 0 ? "，取消重复 " + (-nDup) + " 句" : ""));
      if (res.notes) { log("[ai] " + res.notes); }
      setStatus(note + " —— 正在自动写回 AU…", "ok");
      log(note);
    } catch (e) {
      setStatus("AI 纠错异常：" + (e && e.message ? e.message : e), "err");
      log("[!] " + (e && e.stack ? e.stack : e));
    } finally {
      state.busy = false;
      updateAIButton();
      updateApplyButton();
    }
  }

  async function runASR() {
    if (state.busy) { return; }

    if (!node.cp || !node.fs) {
      setStatus("没有 Node 环境，无法调用识别", "err");
      log("CEP 面板需要 --enable-nodejs。检查 CSXS/manifest.xml 的 CEFCommandLine。");
      return;
    }
    // 每次识别前重新解析模型包路径（外置「语音识别模型包」）
    applyModelPaths();
    var packRoot = PACK_ROOT;
    var pk = packInfo(packRoot);
    var asrKind = ($("selEngine") && $("selEngine").value) === "sensevoice" ? "sensevoice" : "qwen3";
    var ggufPath = asrKind === "sensevoice" ? pk.sv : pk.qwen;
    var pyExe = pk.py;

    if (!packRoot) {
      setStatus("尚未接入「语音识别模型包」", "err");
      log("请到 设置 → 模型目录（语音识别模型包）选择模型包目录（纯英文路径），或运行 install.bat 后重开面板。");
      state.busy = false;
      $("btnASR").disabled = false;
      return;
    }
    if (!pk.ascii) {
      setStatus("模型包路径含中文，无法加载", "err");
      log("[!] 模型包路径含中文/非 ASCII 字符：" + packRoot);
      log("识别引擎底层按窄字符路径打开文件，请把模型包移动到纯英文路径（如 C:\\Speech-Model-Pack）后重新选择。");
      state.busy = false;
      $("btnASR").disabled = false;
      return;
    }
    if (!pk.okPy || !pk.okDll || !pk.okSpx) {
      setStatus("模型包环境不完整", "err");
      log("模型包目录缺少必要组件（包内 Python / crispasr.dll / SPX Aligner）：" + packRoot);
      log("可在设置里点「检测模型包」查看具体缺哪一项。");
      state.busy = false;
      $("btnASR").disabled = false;
      return;
    }
    if (!exists(ggufPath)) {
      setStatus("找不到识别模型 gguf", "err");
      log("缺少模型文件：" + ggufPath);
      state.busy = false;
      $("btnASR").disabled = false;
      return;
    }

    var info = await loadDoc();
    // 未保存过的文档 path 是空串（AU 对新建/未落盘的文档就是不给路径），
    // 这种文档照样能识别——先把当前时间轴导出成 wav 再用，所以只要求"有活动文档"。
    if (!info) {
      setStatus("请先打开一个音频文件", "err");
      state.busy = false;
      $("btnASR").disabled = false;
      return;
    }

    state.busy = true;
    $("btnASR").disabled = true;
    clearLog();

    var lang = $("selLang").value;
    // 断句口径与 PR 字幕助手一致：每行最多 N 字（超出按标点和停顿断行）+ 硬上限 M 字，
    // 浮动固定 4 字（由 transcribe.py 的 --chars-tol 默认值给），面板不再暴露浮动。
    var chars = Math.max(8, Math.min(40, parseInt($("inpChars").value, 10) || 20));
    var hard = parseInt(($("inpHard") || {}).value, 10) || 34;
    hard = Math.max(chars, Math.min(60, hard));
    if ($("inpChars")) { $("inpChars").value = chars; }
    if ($("inpHard")) { $("inpHard").value = hard; }
    var hot = ($("inpHot") && $("inpHot").value) || "";

    log("文件：" + (info.path || ((info.displayName || "未命名") + "（还没保存到磁盘）")));
    log("时长：" + fmtTime(info.duration / info.sampleRate) + "  采样率 " + info.sampleRate);
    var cpuOn = !!($("chkCpu") && $("chkCpu").checked);
    var engineName = (asrKind === "sensevoice" ? "SenseVoice Small Q8（极速）" : "Qwen3-ASR 0.6B Q8") + (cpuOn ? " (CPU)" : " (GPU)");
    log("引擎：" + engineName + "   语言：" + lang + "   每行最多：" + chars + " 字（硬上限 " + hard + " 字）");

    // 关键：文档有未保存的修改时，磁盘上的音频和当前时间轴不一致（例如删除了静音、裁剪过），
    // 必须先把"当前文档"导出一份再识别，否则时间戳整体对不上。
    // 基准名：有磁盘路径就用文件名，没有（未保存的文档）就用 AU 里的显示名
    var docBase = String(info.path || "").replace(/^.*[\\\/]/, "").replace(/\.[^.]+$/, "");
    if (!docBase) { docBase = safeBase(String(info.displayName || "")) || "未命名音频"; }
    var audioPath = info.path;
    if (info.dirty || !info.path) {
      var expDir = OUT_DIR + "/_export";
      try { if (!node.fs.existsSync(expDir)) { node.fs.mkdirSync(expDir, { recursive: true }); } } catch (e0) { }
      var expPath = expDir + "/" + safeBase(docBase) + ".wav";
      log(!info.path ? "文档还没保存到磁盘 → 先导出当前音频再识别" : "检测到未保存的修改 → 先导出当前音频再识别");
      log("导出到：" + expPath);
      var er = await jsx("AU_EXPORT_DOC(" + JSON.stringify(expPath) + ")");
      log("导出结果：" + er);
      if (String(er).indexOf("OK") === 0) {
        audioPath = expPath;
      } else if (!info.path) {
        log("[!] 导出失败，而且这份文档没有磁盘文件可退");
        setStatus("导出当前音频失败，无法识别", "err");
        state.busy = false;
        $("btnASR").disabled = false;
        return;
      } else {
        log("导出失败，退回使用磁盘文件（时间戳可能与当前时间轴不一致）");
      }
    }
    log("------------------------------------------------------------");
    setStatus("正在识别…", "busy");

    // 识别结果 json 统一落到 out/<音频名>/：transcribe.py 把 --out 当输出目录（.markers.csv 由本面板写），
    // 文件名取音频的 stem，所以这里必须和下面算 jsonPath 时用的是同一个基准名
    var asrBase = docBase;
    var asrDir = ensureDir(OUT_DIR + "/" + safeBase(asrBase));
    var args = [
      ASR_PY,
      "--audio", audioPath,
      "--out", asrDir,
      "--lang", lang,
      "--max-chars", String(chars),
      "--hard-max", String(hard)
    ];
    args.push("--engine", "crispasr", "--model-pack", packRoot, "--asr-model", asrKind,
              "--crispa-model", ggufPath, "--spx-root", packRoot, "--spx-quality", "fast");
    if (cpuOn) { args.push("--no-gpu"); }
    log("gguf：" + ggufPath);
    log("字级对齐器：SPX Aligner（模型包内置，quality=fast）");

    // 忠实分段：两种引擎都走同一套（segplan 切分 + 段内再拆重录）
    var segEl = $("chkSeg");
    var segOn = segEl ? !!segEl.checked : true;
    args.push("--segment", segOn ? "auto" : "off");
    log("忠实分段：" + (segOn ? "开（按静音切分 + 段内再拆重录）" : "关（整段识别）"));

    var dupEl = $("inpDup");
    var dupMin = dupEl ? parseInt(dupEl.value, 10) : 4;
    if (!isFinite(dupMin)) { dupMin = 4; }
    dupMin = Math.max(2, Math.min(20, dupMin));
    if (dupEl) { dupEl.value = String(dupMin); }
    args.push("--dup-min", String(dupMin));
    log("重复判定：" + dupMin + " 字");

    var silenceDb = silenceThresholdDb();
    var snapDb = snapThresholdDb();
    var splitEl = $("inpSplit");
    var splitSec = splitEl ? (parseInt(splitEl.value, 10) || 60) : 60;
    splitSec = Math.max(20, Math.min(300, splitSec));
    if (splitEl) { splitEl.value = String(splitSec); }
    args.push("--split-max", String(splitSec));
    log("按静音切分：每段最长 " + splitSec + " 秒（切点落在句子之间的静音里）");
    args.push("--silence-db", String(silenceDb));
    args.push("--noise-db", String(silenceDb));
    args.push("--snap-db", String(snapDb));
    log("静音阈值：" + silenceDb + " dB（低于它的算静音，按它分段）");
    log("吸附交界阈值：" + snapDb + " dB（只影响时间戳吸附，与静音阈值无关）");

    var snapEl = $("chkSnap");
    var snapOn = snapEl ? !!snapEl.checked : true;
    var winEl = $("inpSnapWin");
    var snapWin = winEl ? parseFloat(winEl.value) : 0.45;
    if (!isFinite(snapWin)) { snapWin = 0.45; }
    snapWin = Math.max(0.1, Math.min(1.5, snapWin));
    if (winEl) { winEl.value = String(snapWin); }
    if (!snapOn) { args.push("--no-snap"); }
    args.push("--snap-window", String(snapWin));
    log("时间戳吸附静音边界：" + (snapOn ? "开（半径 " + snapWin + " 秒）" : "关"));

    var offEl = $("inpOffset");
    var off = offEl ? parseFloat(offEl.value) : 0;
    if (isFinite(off) && Math.abs(off) > 0.0001) {
      args.push("--offset", String(off));
      log("起点校正：" + (off > 0 ? "+" : "") + off + " 秒");
    }

    var scrEl = $("inpScript");
    var scrPath = scrEl ? String(scrEl.value || "").trim() : "";
    if (scrPath) {
      if (!node.fs.existsSync(scrPath)) {
        log("[!] 找不到标准文稿：" + scrPath + "（本次不做文稿校正）");
      } else {
        args.push("--script", scrPath);
        log("标准文稿：" + scrPath);
      }
    }

    if (!node.fs.existsSync(OUT_DIR)) {
      try { node.fs.mkdirSync(OUT_DIR, { recursive: true }); } catch (e) { }
    }

    var env = Object.assign({}, process.env, { PYTHONIOENCODING: "utf-8", PYTHONUTF8: "1" });

    var exitCode = null;
    var tIns = Date.now();
    await new Promise(function (resolve) {
      var child;
      try {
        child = node.cp.spawn(pyExe, args, { env: env, windowsHide: true });
      } catch (e) {
        log("启动失败：" + (e && e.message ? e.message : e));
        resolve();
        return;
      }

      function onData(buf) {
        String(buf).split(/\r?\n/).forEach(function (ln) {
          if (ln.trim()) { logLine(ln); }
        });
      }

      child.stdout.on("data", onData);
      child.stderr.on("data", onData);
      child.on("error", function (e) {
        log("进程错误：" + (e && e.message ? e.message : e));
      });
      child.on("close", function (code) {
        log("------------------------------------------------------------");
        log("识别进程退出码：" + code);
        exitCode = code;
        resolve();
      });
    });

    // 读取 JSON 结果
    var base = asrBase || String(info.path).replace(/^.*[\\\/]/, "").replace(/\.[^.]+$/, "");
    // 每个音频一个文件夹：out/<音频名>/，识别 json 与打标 csv、快照都放里面
    var jsonPath = (asrDir || ensureDir(OUT_DIR + "/" + safeBase(base))) + "/" + base + ".json";
    // 只认「这次」跑出来的结果：退出码 0 + 文件是刚写的。
    // 否则同名 json 可能还是上一次识别的旧结果，看上去就像"识别完把旧时间戳又恢复出来了"。
    var fresh = false;
    try { fresh = node.fs.statSync(jsonPath).mtimeMs >= tIns - 2000; } catch (eSJ) { }
    var segs = (exitCode === 0 && fresh) ? loadSegments(jsonPath) : null;
    if (!segs && exitCode !== 0) {
      log("识别失败（退出码 " + exitCode + "），列表保持不动；旧结果文件不采用。");
    }
    if (segs) {
      state.lastAudio = audioPath;
      state.extra = [];
      var chkB = $("chkBreathe");
      if (chkB && chkB.checked) {
        setStatus("分析气口…", "busy");
        state.extra = await analyzeBreaths(audioPath);
        log("气口 " + state.extra.length + " 处");
      }
      state.segments = segs;
      state.pool = segs.slice();
      state.extra = clipExtras(mergeExtras(state.extra, segs), segs);
      state.synced = false;
      state.jsonPath = jsonPath;
      renderList();
      setStatus("识别完成：" + segs.length + " 句", "ok");
      log("结果：" + jsonPath);
      await autoWriteAfterASR();
    } else {
      setStatus("识别结束，但没找到结果文件", "warn");
      log("预期结果文件：" + jsonPath);
    }

    state.busy = false;
    $("btnASR").disabled = false;
  }

  function loadSegments(jsonPath) {
    if (!node.fs) { return null; }
    try {
      if (!node.fs.existsSync(jsonPath)) { return null; }
      var raw = node.fs.readFileSync(jsonPath, "utf8");
      var data = JSON.parse(raw);
      var arr = data.sentences || data.segments || [];
      var byIdx = {};
      arr.forEach(function (s) { if (isFinite(s.index)) { byIdx[Number(s.index)] = String(s.text || ""); } });
      return arr.map(function (s) {
        // dup_of 是识别时给的"和哪一条重复"，存成文本，裁剪挪动后还能重新对上
        var keep = (s.dup && isFinite(s.dup_of)) ? byIdx[Number(s.dup_of)] : "";
        return {
          start: Number(s.start), end: Number(s.end), text: String(s.text || ""),
          dup: !!s.dup, dupOf: Number(s.dup_of) || 0, dupText: keep || ""
        };
      }).filter(function (s) { return isFinite(s.start) && s.text; });
    } catch (e) {
      log("读取结果失败：" + (e && e.message ? e.message : e));
      return null;
    }
  }


  // JSX 字符串实参：只保留单行、转义反斜杠和双引号（ExtendScript 里是普通字符串字面量）
  function jsq(s) {
    return String(s == null ? "" : s).replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/[\r\n\t]/g, " ");
  }

  // 走常驻服务发一条 AU 标记命令：next / prev（跳并选中）、del（删所选）、del-all（全删）
  function memMarksAct(act) {
    return new Promise(function (resolve) {
      if (!node.fs) { resolve(null); return; }
      var CMD = OUT_DIR + "/cut_cmd.json";
      var RES = OUT_DIR + "/cut_res.json";
      var t0 = Date.now();
      try {
        node.fs.writeFileSync(CMD, JSON.stringify({ ts: t0, marks: act }));
      } catch (e) { resolve(null); return; }
      var iv = setInterval(function () {
        var o = null;
        try { o = JSON.parse(node.fs.readFileSync(RES, "utf8")); } catch (e2) { }
        if (o && Number(o.ts) >= t0) {
          clearInterval(iv);
          try { node.fs.unlinkSync(CMD); } catch (e3) { }
          resolve(o);
        } else if (Date.now() - t0 > 2000) {
          clearInterval(iv);
          try { node.fs.unlinkSync(CMD); } catch (e4) { }
          resolve(null);
        }
      }, 10);
    });
  }

  // 换标红/取消标红立即生效：定位这一条标记 → 35079 只删它 → 原地补一条新名字的标记。
  // 不整份重写（那是「应用标记改动」干的事），一条 Ctrl+Z 就能撤回这一点改动。
  // 1.2.10：连按 R（或连续改正文）时按顺序排队，不再因为「上一条还没写完」直接判失败——
  // 以前那样会退化成整份重写（35080 删光所有标记再全量写回），既慢又容易和 AU 的标记重绘打架。
  var MKCHAIN = null;
  function replaceOneMarker(seg) {
    var prev = MKCHAIN || Promise.resolve();
    var run = prev.then(function () { return replaceOneMarkerNow(seg); },
      function () { return replaceOneMarkerNow(seg); });
    MKCHAIN = run.then(function () { }, function () { });
    return run;
  }

  async function replaceOneMarkerNow(seg) {
    if (!seg || !state.synced) { return false; }
    // 整份写回会把标记全删再重建，插在它中间定位一定失败：先等它结束（最多 3 秒）
    for (var wA = 0; wA < 60 && APPLYING; wA++) { await sleep(50); }
    if (APPLYING) { return false; }
    var t0 = Date.now();
    try {
      var info0 = await jsxJSON("AU_DOC_INFO2()");
      if (!info0 || !Number(info0.markers)) { return false; }
      var sr = Number(state.sr || 0) || Number(info0.sampleRate || 0) || 48000;
      var want = Math.round(Number(seg.start) * sr);
      var tol = Math.round(sr * 0.002);          // 2ms
      var back = Math.max(0, want - Math.round(sr * 0.004));   // 提前 4ms 定位，避免正好压在标记起点上
      var r = await jsx("AU_SEEK(" + (back / sr).toFixed(4) + ")");
      if (r.indexOf("OK") !== 0) { return false; }
      var nav = await memMarksAct("next");
      if (!nav || !nav.ok) { return false; }
      await sleep(40);
      var info1 = await jsxJSON("AU_DOC_INFO2()");
      var ph = info1 ? Number(info1.playhead) : -1;
      if (!(ph >= 0)) { return false; }
      if (Math.abs(ph - want) > tol) {            // 第一条标记在 0 附近之类：往目标方向再挪一次
        var fix = await memMarksAct(ph < want ? "next" : "prev");
        if (!fix || !fix.ok) { return false; }
        await sleep(40);
        var info2 = await jsxJSON("AU_DOC_INFO2()");
        ph = info2 ? Number(info2.playhead) : -1;
        if (!(ph >= 0) || Math.abs(ph - want) > tol) { dbg("mkone", "miss want=" + want + " ph=" + ph); return false; }
      }
      var before = Number(info1.markers || 0);
      var del = await memMarksAct("del");
      if (!del || !del.ok) { return false; }
      await sleep(40);
      var info3 = await jsxJSON("AU_DOC_INFO2()");
      if (!info3 || Number(info3.markers) !== before - 1) { dbg("mkone", "del count " + (info3 && info3.markers) + "/" + before); return false; }
      var nm = (seg.dup ? "[R] " : SUB_PREFIX) + sanitize(seg.text);
      var tp = seg.dup ? "subclip" : "cue";
      var s0 = Number(seg.start), e0 = Number(seg.end);
      var add = await jsx('AU_MARK_ADD(' + s0.toFixed(3) + "," + e0.toFixed(3) + ',"' + jsq(nm) + '","' + tp + '")');
      if (add.indexOf("OK") !== 0) { dbg("mkone", "add " + add); return false; }
      state.pool = state.segments.slice();
      dbg("mkone", "ok " + (Date.now() - t0) + "ms " + nm.slice(0, 16));
      return true;
    } catch (e) {
      dbg("mkone", "err " + e);
      return false;
    } finally { }
  }

  // --- 写入标记 ---
  function buildTSV(segments) {
    var rows = segments.map(function (s) {
      return String(s.start) + "\t" + String(s.end) + "\t" + (s.dup ? "1" : "0") + "\t" + sanitize(s.text);
    });
    // 额外条目只有气口：时间轴上写成 [B]/track 标记（老快照里残留的间隙不再写）
    (state.extra || []).forEach(function (x) {
      if (x.kind && x.kind !== "breath") { return; }
      var label = sanitize(x.text);
      if (!label) { label = "气口 " + Number(x.end - x.start).toFixed(2) + "s"; }
      if (!(x.end > x.start + 0.01)) { return; }
      rows.push(String(x.start) + "\t" + String(x.end) + "\t2\t" + label);
    });
    return rows.join("\n") + "\n";
  }

  // 两个互不影响的阈值（dBFS，-99..-10）：
  //   静音：低于它的算静音，决定「按静音分段」的切分点；
  //   音频：时间戳吸附判断「有声/静音交界」用的阈值。
  function dbInput(id, dflt) {
    var el = $(id);
    var v = el ? parseFloat(el.value) : dflt;
    if (!isFinite(v)) { v = dflt; }
    v = Math.max(-99, Math.min(-10, v));
    if (el) { el.value = String(v); }
    return v;
  }

  function silenceThresholdDb() { return dbInput("inpNoiseDb", -48); }

  function snapThresholdDb() { return dbInput("inpSnapDb", -38); }

  // 气口：对「当前时间轴导出的音频」跑能量 + 频谱判别（间隙 1.2.0 起不再检测）
  async function analyzeBreaths(audioPath) {
    if (!audioPath || !node.fs.existsSync(audioPath)) { return []; }
    var outJson = docFile("breaths.json");
    try { if (node.fs.existsSync(outJson)) { node.fs.unlinkSync(outJson); } } catch (e) { }
    var code = await runPy([ASR_DIR + "/analyze_breaths.py", "--in", audioPath, "--out", outJson],
      function (ln) { log("[气口] " + ln); });
    if (code !== 0 || !node.fs.existsSync(outJson)) { log("气口分析失败（exit " + code + "）"); return []; }
    var items = [];
    try {
      var d = JSON.parse(node.fs.readFileSync(outJson, "utf8"));
      items = d.items || [];
    } catch (e) { log("读 breaths.json 失败：" + e); return []; }
    return normExtras(items.map(function (x) {
      return {
        start: Number(x.start), end: Number(x.end), kind: "breath",
        text: "气口 " + Number(x.dur).toFixed(2) + "s"
      };
    }));
  }


  // 识别完成后自动写标记：文档里有旧标记就先让 AU 自己删掉（可撤销），再整份重写。
  // 以前只能「关文档重开」丢标记，现在走「编辑 > 标记 > 删除所有标记」（命令 35080）。
  async function autoWriteAfterASR() {
    if (!state.segments.length) { return; }
    var d = await loadDoc();
    if (!d) { return; }
    var existing = d.markers != null ? Number(d.markers) : 0;
    if (existing > 0) {
      var c0 = await memMarksClear();
      if (!c0 || !c0.ok) {
        setStatus("旧标记删不掉（常驻服务没在跑？），先手动清一下再写", "err");
        return;
      }
      if (!(await waitMarksZero(2000))) { setStatus("旧标记还没删完，先别写", "err"); return; }
      log("[识别] 已删掉旧标记 " + existing + " 条（AU 里 Ctrl+Z 可撤回），开始写新的");
    }
    await doWrite();
  }

  // 真正落盘写入（假定文档里没有旧标记）
  async function doWrite() {
    if (!state.segments.length) { setStatus("没有字幕可写", "warn"); return; }
    if (!node.fs) { setStatus("没有 Node 环境，无法写临时文件", "err"); return; }

    if (!node.fs.existsSync(OUT_DIR)) {
      try { node.fs.mkdirSync(OUT_DIR, { recursive: true }); } catch (e) { }
    }
    state.tsvPath = docFile("current.tsv");
    try {
      node.fs.writeFileSync(state.tsvPath, buildTSV(state.segments), "utf8");
    } catch (e) {
      setStatus("写临时文件失败：" + (e && e.message ? e.message : e), "err");
      return;
    }

    setStatus("正在写入标记…", "busy");
    state.markWriteAt = Date.now();
    var r = await jsx('AU_SUB_WRITE("' + state.tsvPath + '", "' + SUB_PREFIX + '")');
    log("写入：" + r);
    if (r.indexOf("OK") === 0) {
      state.synced = true;
      state.pool = state.segments.slice();
      state.marksDirty = false;
      updateApplyButton();
    }

    if (r.indexOf("OK") === 0) {
      setStatus("已写入 " + state.segments.length + " 条字幕标记", "ok");
      await loadDoc();
      await writeDiagDump();
    } else {
      setStatus("写入失败", "err");
    }
  }


  function clearList() {
    state.segments = [];
    state.pool = [];
    state.active = -1;
    state.synced = false;
    state.marksDirty = false;
    state.extra = [];
    renderList();
  }

  // --- 删一句：把音频真的剪掉 ---
  function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

  function ts() {
    var d = new Date();
    var p = function (n) { return (n < 10 ? "0" : "") + n; };
    return d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + "_" + p(d.getHours()) + p(d.getMinutes()) + p(d.getSeconds());
  }

  function runPy(args, onLine) {
    return new Promise(function (resolve) {
      if (!node.cp) { resolve(-1); return; }
      // Python 在中文 Windows 上默认按 cp936 写 stderr，面板日志会乱码；强制 UTF-8
      var env = null;
      try {
        if (typeof process !== "undefined" && process.env) {
          env = {};
          for (var ek in process.env) { env[ek] = process.env[ek]; }
          env.PYTHONIOENCODING = "utf-8";
          env.PYTHONUTF8 = "1";
        }
      } catch (e) { env = null; }
      var opts = { cwd: ROOT, windowsHide: true };
      if (env) { opts.env = env; }
      var child = node.cp.spawn(PY, args, opts);
      child.stdout.on("data", function (d) {
        String(d).split(/\r?\n/).forEach(function (ln) {
          if (ln.trim()) { if (onLine) { onLine(ln); } else { log(ln); } }
        });
      });
      child.stderr.on("data", function (d) {
        String(d).split(/\r?\n/).forEach(function (ln) { if (ln.trim()) { log("[py] " + ln); } });
      });
      child.on("error", function (e) { log("[cut] 启动失败：" + e); resolve(-1); });
      child.on("close", function (code) { resolve(code); });
    });
  }

  // 跑一个 python 脚本，只要它 stdout 最后一行 JSON（au_batch.py 等用）
  function runPyJSON(args) {
    return new Promise(function (resolve) {
      if (!node.cp) { resolve(null); return; }
      var buf = [];
      runPy(args, function (ln) { buf.push(ln); log("[py] " + ln); }).then(function () {
        for (var i = buf.length - 1; i >= 0; i--) {
          var s = String(buf[i]).trim();
          if (s.charAt(0) !== "{") { continue; }
          try { resolve(JSON.parse(s)); return; } catch (e) { }
        }
        resolve(null);
      });
    });
  }

  // 走常驻服务（overlay/au_live.py）里已缓存的句柄删区间：毫秒级，不新起 python 进程。
  // 返回 {ok, applied:[[a,b]...], err} 或 null（服务没在跑 / 超时）。
  function memCut(secRanges, opts) {
    opts = opts || {};
    return new Promise(function (resolve) {
      if (!node.fs) { resolve(null); return; }
      var CMD = OUT_DIR + "/cut_cmd.json";
      var RES = OUT_DIR + "/cut_res.json";
      var t0 = Date.now();
      try {
        node.fs.writeFileSync(CMD, JSON.stringify({
          ts: t0, sr: Number(state.sr || 0) || 48000, ranges: secRanges,
          batch: !!opts.batch, zoomFocus: !!opts.zoomFocus
        }));
      } catch (e) { resolve(null); return; }
      var iv = setInterval(function () {
        var o = null;
        try { o = JSON.parse(node.fs.readFileSync(RES, "utf8")); } catch (e2) { }
        if (o && Number(o.ts) >= t0) {
          clearInterval(iv);
          try { node.fs.unlinkSync(CMD); } catch (e3) { }
          resolve(o);
        } else if (Date.now() - t0 > (opts.timeout || 2500)) {
          clearInterval(iv);
          try { node.fs.unlinkSync(CMD); } catch (e4) { }
          resolve(null);
        }
      }, 10);
    });
  }

  // 让常驻服务发 AU 自己的「编辑 > 标记 > 删除所有标记」（可撤销）。
  // 整份重写标记、清除字幕标记都先走它，不再关文档重开。
  function memMarksClear() {
    return new Promise(function (resolve) {
      if (!node.fs) { resolve(null); return; }
      var CMD = OUT_DIR + "/cut_cmd.json";
      var RES = OUT_DIR + "/cut_res.json";
      var t0 = Date.now();
      try {
        node.fs.writeFileSync(CMD, JSON.stringify({ ts: t0, markers: "clear" }));
      } catch (e) { resolve(null); return; }
      var iv = setInterval(function () {
        var o = null;
        try { o = JSON.parse(node.fs.readFileSync(RES, "utf8")); } catch (e2) { }
        if (o && Number(o.ts) >= t0) {
          clearInterval(iv);
          try { node.fs.unlinkSync(CMD); } catch (e3) { }
          resolve(o);
        } else if (Date.now() - t0 > 3000) {
          clearInterval(iv);
          try { node.fs.unlinkSync(CMD); } catch (e4) { }
          resolve(null);
        }
      }, 10);
    });
  }

  // 等 AU 真的把标记删完（发完 35080 后是 UI 线程在处理，可能还要几十毫秒）。
  // 不等就写，会和没来得及删的旧标记叠在一起。
  function waitMarksZero(ms) {
    var t0 = Date.now();
    return new Promise(function (resolve) {
      var step = function () {
        jsxJSON("AU_DOC_INFO2()").then(function (d) {
          if (d && d.markers != null && Number(d.markers) === 0) { resolve(true); return; }
          if (Date.now() - t0 > (ms || 1500)) { resolve(false); return; }
          setTimeout(step, 100);
        }, function () { resolve(false); });
      };
      step();
    });
  }

  // 面板「重新校准」：请后台服务丢掉旧基址、全量重扫一次 AU 内存里的选区/视图记录
  function recalMem() {
    return new Promise(function (resolve) {
      if (!node.fs) { setStatus("没有 Node 环境", "err"); resolve(null); return; }
      var CMD = OUT_DIR + "/recal_cmd.json";
      var RES = OUT_DIR + "/recal_res.json";
      var t0 = Date.now();
      try {
        node.fs.writeFileSync(CMD, JSON.stringify({ ts: t0 }));
      } catch (e) {
        setStatus("写校准命令失败", "err");
        resolve(null);
        return;
      }
      setStatus("正在重新定位选区/视图…");
      var hint = $("recalHint");
      if (hint) { hint.textContent = "正在重扫内存…"; }
      var iv = setInterval(function () {
        var o = null;
        try { o = JSON.parse(node.fs.readFileSync(RES, "utf8")); } catch (e2) { }
        if (o && Number(o.ts) >= t0) {
          clearInterval(iv);
          if (o.ok && o.state) {
            var ms = o.state;
            var srr = Number(o.sr) || Number(state.sr) || 48000;
            var msg = "视图 " + fmtTime(ms.viewStart / srr) + " → " + fmtTime(ms.viewEnd / srr) + " 秒";
            setStatus("已重新定位：" + msg, "ok");
            if (hint) { hint.textContent = msg; }
            log("[校准] 新地址 " + (o.base ? ("0x" + Number(o.base).toString(16)) : "?") +
              " 视图 " + ms.viewStart + ".." + ms.viewEnd + " 选区 " + ms.selStart + ".." + ms.selEnd);
          } else {
            setStatus("没找到选区/视图记录（AU 里打开一个文档再试）", "err");
            if (hint) { hint.textContent = "没找到，AU 里先打开一个文档"; }
            log("[校准] 失败 " + JSON.stringify(o));
          }
          resolve(o);
        } else if (Date.now() - t0 > 4000) {
          clearInterval(iv);
          setStatus("校准超时（后台服务没在跑？）", "err");
          if (hint) { hint.textContent = "超时，后台服务没在跑？"; }
          resolve(null);
        }
      }, 60);
    });
  }

  // 计算某个时间点被剪掉后应落在哪
  function shiftTime(t, ranges) {
    var d = 0;
    ranges.forEach(function (r) {
      if (t >= r[1]) { d += (r[1] - r[0]); }
      else if (t > r[0]) { d += (t - r[0]); }
    });
    return Math.max(0, t - d);
  }

  function cutPendingCount() {
    var n = state.segments.filter(function (s) { return s.cut; }).length;
    (state.extra || []).forEach(function (x) { if (x.cut) { n++; } });
    return n;
  }

  // R 键：人工审核后纠正"标红"（重复补录）判断。
  // 立即生效：定位这条标记 → 35079 只删它 → 原地补一条新的（[S]/[R] 换色当场可见），
  // 不再攒着等「应用标记改动」（那是整份重写，一条改动也要重写全部标记）。
  // 定位失败（标记被手动挪过 / 常驻服务没在跑）就退回老路：置脏，等用户点「应用标记改动」。
  function toggleDup(idx) {
    var seg = state.segments[idx];
    if (!seg) { return; }
    seg.dup = !seg.dup;
    var want = seg.dup;
    state.active = idx;
    renderList();
    updateApplyButton();
    setStatus((want ? "已标红：" : "已取消标红：") + seg.text, "warn");
    replaceOneMarker(seg).then(function (ok) {
      if (ok) {
        setStatus((want ? "已标红并写回 AU：" : "已取消标红并写回 AU：") + seg.text, "ok");
      } else {
        state.marksDirty = true;
        updateApplyButton();
        scheduleAutoApply(300);
        setStatus("已" + (want ? "标红" : "取消标红") + "，但没能实时写回，正在整份重写…", "warn");
      }
    });
  }

  // 整份重写（改正文、AI 纠错这类一次性改动）仍然攒着，等用户点「应用标记改动」：
  // 写一次就是「删掉旧标记 + 整份重写」，AU 的 Undo 历史会被一键一屏。
  // 单条「换标红」不走这条路：toggleDup 直接用 35079 删那一条、原地补一条新的（见 replaceOneMarker）。
  // （35079 只认标记面板里的选中集，但 35593「移至下一点」落到哪条标记就会选中哪条，
  //   所以脚本也能定点操作单条标记，不必整份重写。）
  var APPLYING = false;
  // 1.2.7 起没有「应用标记改动」按钮：需要写回的改动（AI 纠错批量改字、极少数没能实时写回的
  // 单条换色）会在 0.6 秒后自己整份重写一次，不用用户再点。
  var AUTO_APPLY_T = null;
  function scheduleAutoApply(delay) {
    if (AUTO_APPLY_T) { clearTimeout(AUTO_APPLY_T); }
    AUTO_APPLY_T = setTimeout(function () {
      AUTO_APPLY_T = null;
      if (!state.marksDirty) { return; }
      if (state.busy || APPLYING) { scheduleAutoApply(400); return; }
      applyMarks();
    }, delay === undefined ? 600 : delay);
  }

  // 1.2.7：按钮已删除；保留这个函数是因为很多地方用「状态变了」来调用它。
  // 真正需要写回的改动由 scheduleAutoApply() 自动排队。
  function updateApplyButton() { }

  // 把列表里的改动写回 AU：先让 AU 自己删掉时间轴上的旧标记（可撤销），再整份重写。
  // 不关文档、不碰磁盘文件，未保存的音频编辑也不会丢。
  async function applyMarks() {
    if (APPLYING) { return; }
    if (!state.segments.length) { setStatus("没有字幕", "warn"); return; }
    APPLYING = true;
    updateApplyButton();
    var tAll = Date.now(), tClr = 0;
    try {
      var info = await loadDoc();
      var n = Number((info && info.markers) || 0);
      if (n > 0) {
        setStatus("正在清掉旧标记…", "busy");
        var t0 = Date.now();
        var c = await memMarksClear();
        tClr = Date.now() - t0;
        if (!c || !c.ok) { dbg("apply", "clear fail"); setStatus("旧标记删不掉（常驻服务没在跑？）", "err"); return; }
        if (!(await waitMarksZero(2000))) { dbg("apply", "clear timeout"); setStatus("旧标记还没删完，先别写", "err"); return; }
        log("[应用] 已删掉旧标记 " + n + " 条（AU 里 Ctrl+Z 可撤回）");
      }
      await doWrite();
      state.marksDirty = false;
      renderList();
      dbg("apply", "old=" + n + " clear=" + tClr + " total=" + (Date.now() - tAll) + " ms segs=" + state.segments.length);
    } catch (eA) {
      dbg("apply", "err " + eA);
      setStatus("应用失败：" + eA, "err");
    } finally {
      APPLYING = false;
      updateApplyButton();
    }
  }

  function updateCutButton() {
    var b = $("btnCut");
    if (!b) { return; }
    var n = cutPendingCount();
    b.textContent = n ? ("执行裁剪 (" + n + ")") : "执行裁剪";
  }

  // × 只是"标记待剪"，真正剪辑要点「执行裁剪」
  function toggleCut(idx) {
    var seg = state.segments[idx];
    if (!seg) { return; }
    seg.cut = !seg.cut;
    state.active = idx;
    renderList();
    var n = cutPendingCount();
    if (n) { setStatus("已选 " + n + " 句待剪。点「执行裁剪」一次性剪掉。", "warn"); }
    else { setStatus("已取消选择", "ok"); }
  }

  // opts.ranges = [[a,b],...] 时按给定区间剪（选区裁剪），否则剪列表里标了 × 的条目
  // 按"实际剪掉的区间"重排字幕与气口；byRange=按选区剪（被整段剪掉的句子要丢掉）
  function applyCutShifts(applied, byRange, snapshot, extraSnap) {
    var newSegs = [];
    var dropped = 0;
    snapshot.forEach(function (s) {
      // 按 × 标记的那批只在「执行裁剪」时被丢掉；按选区剪时它们不该消失
      if (!byRange && s.cut) { return; }
      var ns = shiftTime(s.start, applied);
      var ne = shiftTime(s.end, applied);
      // 按选区剪时，整句落在被剪区间里的会塌成一个点：直接丢掉
      if (byRange && ne - ns < 0.08) { dropped += 1; return; }
      var ns2 = {
        index: 0, start: ns, end: Math.max(ns, ne), text: s.text, dup: s.dup, chars: s.chars,
        dupOf: s.dupOf, dupText: s.dupText
      };
      // 手动删除（按选区剪）不是「执行裁剪」，不能把用户标好的待剪状态清掉
      if (byRange && s.cut) { ns2.cut = true; }
      newSegs.push(ns2);
    });
    if (dropped) { log("[选区] " + dropped + " 句完全落在被剪区间里，已移除"); }
    newSegs.forEach(function (s, i) { s.index = i + 1; });
    state.segments = newSegs;
    state.pool = newSegs.slice();
    state.extra = clipExtras(mergeExtras(extraSnap.map(function (x) {
      if (!byRange && x.cut) { return null; }
      var xs = shiftTime(x.start, applied);
      var xe = shiftTime(x.end, applied);
      var xo = { start: xs, end: Math.max(xs, xe), kind: x.kind, text: x.text };
      if (byRange && x.cut) { xo.cut = true; }     // 手动删除别清掉气口的待剪标记
      return xo;
    }).filter(function (x) { return x && x.end > x.start; }), newSegs), newSegs);
    state.active = -1;
    renderList();
    return dropped;
  }

  // 执行裁剪前把播放指示器挪到时间轴开头：35317 的缩放中心跟着播放头走，
  // 播放头停在哪就从哪放大；上次裁剪后它可能停在文件末尾或越界处。
  // 失败不阻断：视图照旧放大，删除本身不看播放头。
  async function seekCutStart() {
    // 带超时：裁剪流程里不能因为一次 evalScript 不回调就卡住
    var r = await jsx('AU_SEEK("0")', 4000);
    if (r.indexOf("ERR") === 0) {          // 一次没落住（只动了半透明预览指针）就再试一次
      await sleep(220);
      r = await jsx('AU_SEEK("0")', 4000);
    }
    return r.indexOf("ERR") === 0 ? r : "";
  }

  // 让 AU 自己删：不导出、不重开、不换文件。从后往前删（前面的时间不受影响）。
  // 只走「写内存选区 + 让 AU 执行删除」这一条路，精确到采样点、与视图无关。
  // 逐条真实鼠标拖选那套兜底已彻底删除（1.2.0 起）：它要靠 AU 吸附、反复跳转/粘贴，
  // 实际删出来的音频有残渣，用户实测「完全不能用」——宁可直接报错也不再兜底。
  async function executeCutsDirect(merged, byRange) {
    var t0 = Date.now();
    var applied = [];
    var failed = null;
    var snapshot = JSON.parse(JSON.stringify(state.segments));
    var extraSnap = JSON.parse(JSON.stringify(state.extra || []));
    var sr = Number(state.sr || 0) || 48000;

    // 进程内 MultiDelete 与标记绘制会撞车：时间轴上有标记、且标记落在**可见范围**内时
    // 几乎必现（abe::Marker → UI_DrawSelf 空指针，模态框还会卡住所有 ExtendScript）；
    // 而标记不在可见范围时从不复现。所以删之前先把播放指示器移到时间轴开头、再让视图
    // 放大到 1 ms（au_live 里连按 35317），删完缩回整条文件（35326）。标记仍由 AU 自己挪。
    var mkBefore = 0;
    try {
      var di0 = await jsxJSON("AU_DOC_INFO2()");
      mkBefore = Number((di0 && di0.markers) || 0);
    } catch (e0) { mkBefore = 0; }
    var mkGuard = mkBefore > 0;

    var usedMem = false;
    state.busy = true;
    try {

      // ① 首选：常驻服务（au_live.py）里已缓存的句柄，进程内一次 MultiDelete
      setStatus("在 AU 里删 " + merged.length + " 段…（进程内批量删除）", "busy");
      if (mkGuard) {
        setStatus("先把播放指示器移到开头、再放大视图…", "busy");
        var seekErr = await seekCutStart();
        if (seekErr) {
          log("[直接编辑] 播放指示器没移到开头（" + seekErr + "），按当前位置放大视图");
        } else {
          log("[直接编辑] 播放指示器已移到时间轴开头，再放大视图（时间轴上 " + mkBefore + " 条标记，可见 1 条），避免标记绘制与删除撞车");
        }
      }
      var svc = await memCut(merged, { batch: true, zoomFocus: mkGuard, timeout: 20000 });
      if (svc && svc.ok && (svc.applied || []).length) {
        usedMem = true;
        applied = svc.applied;
        log("[直接编辑] 删掉 " + applied.length + " 段（进程内批量 MultiDelete，一次事务，用时 " +
          (Date.now() - t0) + " ms）");
      } else if (svc && (svc.applied || []).length) {
        usedMem = true;
        applied = svc.applied;
        failed = svc;
        log("[直接编辑] 批量删除删了 " + applied.length + " 段后中断：" + (svc.err || "?") + " " + (svc.msg || ""));
      } else if (svc) {
        log("[直接编辑] 常驻服务不可用（" + (svc.err || "?") + " " + (svc.msg || "") + "），改用独立进程");
      }

      // ② 常驻服务没在跑：起一个一次性进程做同一件事（au_batch.py 的命令行）
      // 但时间轴上有标记时不能走这条路：独立进程没法先放大视图，正是会撞标记渲染的那条。
      if (!usedMem && mkGuard) {
        failed = { err: 'no_service', msg: '常驻服务没在跑' };
        log("[直接编辑] 常驻服务（au_live.py）没在跑，时间轴上又有标记 → 不走独立进程批量删除（会撞标记渲染）；重载面板让它重新起来再试");
      }
      if (!usedMem && !mkGuard) {
        var memArg = merged.map(function (r) { return r[0].toFixed(4) + ":" + r[1].toFixed(4); }).join(",");
        var mx = await runPyJSON([ROOT + "/overlay/au_batch.py", "--ranges", memArg,
          "--dur", String(state.dur || 0), "--sr", String(sr)]);
        if (mx && mx.ok && (mx.applied || []).length) {
          usedMem = true;
          applied = mx.applied;
          log("[直接编辑] 独立进程批量删掉 " + applied.length + " 段（一次事务，用时 " +
            (Date.now() - t0) + " ms）");
        } else {
          failed = mx || { err: "batch_fail", msg: "au_batch.py 没有返回" };
          log("[直接编辑] 删不掉（" + ((mx && (mx.err || mx.msg)) || "没有返回") + "）");
        }
      }
    } finally {
      // 不管删成几段，都按"实际发生的"平移，保证字幕与音频一致
      applyCutShifts(applied, byRange, snapshot, extraSnap);
      state.busy = false;
      updateCutButton();
    }

    if (!applied.length) {
      setStatus("一段都没删掉：" + ((failed && failed.err) || "?"), "err");
      return;
    }

    var total = applied.reduce(function (x, r) { return x + (r[1] - r[0]); }, 0);
    // 时长我们自己就能算准（AU 的记录精确到采样点），不再为一趟 JSX 往返等 0.3–1 s
    state.dur = Math.max(0, Number(state.dur || 0) - total);
    var duEl = document.getElementById("docDur");
    if (duEl) { duEl.textContent = fmtTime(state.dur); }
    renderList();
    // 后台再和 AU 核对一次（不挡按钮完成）
    setTimeout(function () { try { loadDoc(); } catch (eL) { } }, 30);

    log("已直接在 AU 里删掉 " + applied.length + " 段，共 " + total.toFixed(2) + " 秒；剩 " +
      state.segments.length + " 句；总用时 " + (Date.now() - t0) + " ms");

    {
      // 时间轴上已经有标记时不要重写：AU 删音频会把标记一起挪到新位置（实测删 3.0–4.5s 后
      // 1.0/5.0/10.0 变成 1.0/3.5/8.5），再写一遍就是在同一时间点又叠一份，列表随之翻倍。
      // 只有时间轴上一条标记都没有（用户还没写进 AU）时，才需要这一趟写入。
      var mkNow = null;
      try {
        var di2 = await jsxJSON("AU_DOC_INFO2()");
        mkNow = Number((di2 && di2.markers) || 0);
      } catch (eM) { mkNow = null; }
      if (mkNow === null || mkNow > 0) {
        log("[直接编辑] 时间轴上已有 " + (mkNow === null ? "若干" : mkNow) + " 条标记，AU 已跟着挪好，不再重写");
        scheduleSync(200);
      } else {
        await doWrite();
      }
    }
    if (failed) {
      setStatus("删了 " + applied.length + " 段后中断（" + (failed.err || "?") + "），其余没删", "warn");
    } else {
      setStatus("已在 AU 里删掉 " + applied.length + " 段，用时 " + (Date.now() - t0) + " ms" +
        "（音频 + 标记都由 AU 自己处理，一次 Ctrl+Z 全复原）", "ok");
    }
  }

  async function executeCuts(opts) {
    if (state.busy) { setStatus("正在忙，稍等", "warn"); return; }
    var byRange = !!(opts && opts.ranges && opts.ranges.length);
    var picked = byRange ? [] : state.segments.filter(function (s) { return s.cut; });
    var pickedX = byRange ? [] : (state.extra || []).filter(function (x) { return x.cut; });
    if (!byRange && !picked.length && !pickedX.length) { setStatus("\u5148\u70b9\u53f3\u4fa7\u7684 \u00d7 \u9009\u4e2d\u8981\u526a\u7684\u53e5\u5b50\u6216\u6c14\u53e3", "warn"); return; }
    if (!node.fs || !node.cp) { setStatus("\u6ca1\u6709 Node \u73af\u5883", "err"); return; }

    // 有实时状态就直接用（少一趟 JSX 往返，通常省 200-800 ms）
    var info = null;
    var lvNow = liveRead();
    if (lvNow && state.doc && state.doc.path && Number(state.dur) > 0.5) {
      // state.dur 已经是秒，sampleRate 给 1，下面的 dur = duration / sampleRate 才不会算错
      info = { path: state.doc.path, duration: Number(state.dur), sampleRate: 1 };
    } else {
      info = await loadDoc();
    }
    if (!info) { setStatus("没有打开的文档", "err"); return; }
    // 原生编辑不碰磁盘文件：文档还没保存也能剪（AU 在内存里删，撤销也在内存里）
    var dur = info.duration / info.sampleRate;

    var ranges = [];
    var skipped = 0;
    var merged = [];
    if (!byRange) {
    // 剪之前先把「整条时间轴」排好：字幕句 + 气口。
    // 合并规则（用户 2026-11-06 定）：中间没有「未选中的句子」挡着的待剪条目算一段，
    // 从第一条的开头剪到最后一条的结尾，中间不留空白——所以「气口+气口」「句+句」
    // 「句+气口+句」这三种连在一起的情况都只出一条区间。
    var all = [];
    state.segments.forEach(function (s) { all.push({ start: s.start, end: s.end, cls: "s", cut: !!s.cut }); });
    (state.extra || []).forEach(function (x) { all.push({ start: x.start, end: x.end, cls: "x", cut: !!x.cut }); });
    all.sort(function (p, q) { return (p.start - q.start) || (p.end - q.end); });

    // 按「未选中的句子」切段：它前面的算一段，它自己是硬边界（不许剪到它）
    var groups = [];
    var grp = [];
    var capL = 0;                       // 上一个未选中句子的结尾
    all.forEach(function (it) {
      if (it.cls === "s" && !it.cut) {
        if (grp.length) { groups.push({ items: grp, leftCap: capL, rightCap: it.start }); grp = []; }
        capL = Math.max(capL, it.end);
        return;
      }
      grp.push(it);
    });
    if (grp.length) { groups.push({ items: grp, leftCap: capL, rightCap: dur }); }

    groups.forEach(function (g) {
      var a = null;
      var b = null;
      g.items.forEach(function (it) {
        if (!it.cut) { return; }
        if (a === null || it.start < a) { a = it.start; }
        if (b === null || it.end > b) { b = it.end; }
      });
      if (a === null) { return; }       // 这一段里没有要剪的
      // 组内（首尾之间）的气口本来就是空白，跟着一起剪；只有最外两头才向外补白
      var padL = Math.min(0.10, Math.max(0, a - g.leftCap) * 0.5);
      var padR = Math.min(0.10, Math.max(0, g.rightCap - b) * 0.5);
      a = Math.max(g.leftCap, a - padL);
      b = Math.min(dur, Math.min(g.rightCap, b + padR));
      if (b - a > 0.02) { ranges.push([a, b]); }
      else { skipped++; }
    });

    if (skipped) { log("[!] " + skipped + " 处区间为空，跳过"); }
    if (!ranges.length) { setStatus("选中的条目都太短或被台词挡住，没剪", "warn"); return; }

    ranges.sort(function (x, y) { return x[0] - y[0]; });
    ranges.forEach(function (r) {
      var last = merged[merged.length - 1];
      if (last && r[0] <= last[1] + 1e-6) { last[1] = Math.max(last[1], r[1]); }
      else { merged.push([r[0], r[1]]); }
    });
    } else {
      merged = opts.ranges.map(function (r) {
        var a = Math.max(0, Math.min(dur, Number(r[0])));
        var b = Math.max(0, Math.min(dur, Number(r[1])));
        return [a, b];
      }).filter(function (r) { return r[1] - r[0] > 0.02; })
        .sort(function (x, y) { return x[0] - y[0]; });
      var mg = [];
      merged.forEach(function (r) {
        var last = mg[mg.length - 1];
        if (last && r[0] <= last[1] + 1e-6) { last[1] = Math.max(last[1], r[1]); }
        else { mg.push([r[0], r[1]]); }
      });
      merged = mg;
    }
    if (!merged.length) { setStatus("\u6ca1\u6709\u8981\u526a\u7684\u533a\u95f4", "warn"); return; }

    log("待剪区间：" + merged.map(function (r) {
      return r[0].toFixed(2) + "-" + r[1].toFixed(2) + "(" + (r[1] - r[0]).toFixed(2) + "s)";
    }).join("  "));

    // 只走一条路：在 AU 里原地删（导出音频再换文件的老办法已删除）
    await executeCutsDirect(merged, byRange);
  }

  function normPath(p) {
    return String(p || "").split(String.fromCharCode(92)).join("/").toLowerCase();
  }

  // 把当前标记清单写到 out/diag_markers.txt，方便外部检查
  async function writeDiagDump() {
    var dump = await jsx("AU_MARKER_DUMP()");
    log("标记清单：" + dump);
    if (node.fs) {
      try {
        if (!node.fs.existsSync(OUT_DIR)) { node.fs.mkdirSync(OUT_DIR, { recursive: true }); }
        node.fs.writeFileSync(docFile("diag_markers.txt"), dump, "utf8");
      } catch (e) { }
    }
  }

  // 清除字幕标记：发 AU 自己的「编辑 > 标记 > 删除所有标记」（可撤销），再把列表清空
  async function clearMarkers() {
    if (!node.fs) { setStatus("没有 Node 环境", "err"); return; }
    setStatus("正在删除标记…", "busy");
    var c = await memMarksClear();
    if (!c || !c.ok) { setStatus("删不掉标记：常驻服务（au_live.py）没在跑？", "err"); return; }
    var n = state.segments.length;
    clearList();
    setStatus("已删除全部标记" + (n ? ("（列表里的 " + n + " 句也清空了）") : "") + "，AU 里 Ctrl+Z 可撤回", "ok");
    log("[清除] 已发「删除所有标记」命令");
  }

  // 时间轴上「同一时间点 + 同一个名字」的标记只认一份：早期开发版在「执行裁剪」
  // 之后会把整份标记重写一遍（时间点一模一样，只是叠了一层），于是同名标记有 2～4 份，
  // 读回来就成了双倍字幕（用户实测 98 句里一半是叠出来的）。导出/恢复/同步三条路都先过这里。
  function dedupeMarkers(items) {
    var seen = {};
    var out = [];
    (items || []).forEach(function (m) {
      if (!m || typeof m !== "object") { return; }
      var kk = String(m.name || "") + "@" + Math.round((Number(m.sec) || 0) * 1000);
      if (seen[kk]) { return; }
      seen[kk] = 1;
      out.push(m);
    });
    return out;
  }

  // 把列表与 AU 里现有的标记对齐：被删掉的音频段，其标记也已被 AU 删掉，
  // 这里按“标记名”配对（标记名会随剪辑移动，时间才是会变的那个）。
  // ==== 换文档：直接把这份文档的标记读成列表（标记就是字幕的真相）====
  // 以前换文档要手动「清除字幕标记 → 恢复字幕标记」，因为列表是内存里的副本。
  // 现在换文档 = 读一遍新文档的标记，列表就是它本身；只有「待剪 / 气口开关」这类
  // 纯面板状态没有地方存在标记里，按时间就近从这份文档自己的 segments.json 快照套回来。
  var ADOPT = { timer: 0, seq: 0 };

  function scheduleAdopt(reason, ms) {
    if (ZOMBIE || !node.fs) { return; }
    if (ADOPT.timer) { window.clearTimeout(ADOPT.timer); }
    ADOPT.timer = window.setTimeout(function () {
      ADOPT.timer = 0;
      var my = ++ADOPT.seq;
      adoptDocMarkers(reason, my);
    }, ms || 250);
  }

  // 找这份文档自己的列表快照（只用来取「待剪 / 气口开关」，时间仍然以标记为准）
  function segSnapshotFor(key) {
    if (!node.fs || !key) { return null; }
    var cands = [docFile("segments.json")];
    try {
      node.fs.readdirSync(OUT_DIR).forEach(function (nm) {
        if (nm.indexOf(".") >= 0) { return; }
        var p2 = OUT_DIR + "/" + nm + "/segments.json";
        if (cands.indexOf(p2) < 0 && node.fs.existsSync(p2)) { cands.push(p2); }
      });
    } catch (e) { }
    for (var i = 0; i < cands.length; i++) {
      var o = null;
      try { o = JSON.parse(node.fs.readFileSync(cands[i], "utf8")); } catch (e2) { o = null; }
      if (o && o.doc && String(o.doc).toLowerCase() === String(key).toLowerCase()) { return o; }
    }
    return null;
  }

  // 把快照里的勾选状态按「同一句（正文相同、起点差 < 0.15 秒）」套回去
  function mergeCutFlags(segs, extras, snap) {
    if (!snap) { return; }
    var oldS = snap.segments || [];
    segs.forEach(function (sg) {
      for (var i = 0; i < oldS.length; i++) {
        var o = oldS[i];
        if (sanitize(o.text) === sanitize(sg.text)
          && Math.abs((Number(o.start) || 0) - sg.start) < 0.15) { sg.cut = !!o.cut; break; }
      }
    });
    var oldX = snap.extra || [];
    extras.forEach(function (x) {
      for (var j = 0; j < oldX.length; j++) {
        var o2 = oldX[j];
        if (o2.kind === x.kind
          && Math.abs((Number(o2.start) || 0) - x.start) < 0.15) { x.cut = !!o2.cut; break; }
      }
    });
  }

  async function adoptDocMarkers(reason, my) {
    if (ZOMBIE || !node.fs) { return; }
    if (state.busy) { scheduleAdopt(reason, 400); return; }   // 忙的时候下一拍再来
    // state.doc 可能还是上一份文档（换文档那一拍 loadDoc 还没跑），先校准：
    // 不然下面查快照会查错文档，待剪/气口开关就套到别的文档上去了。
    var idNow0 = String(LIVE.docId || "");
    if (!state.doc || !state.doc.path || idNow0.indexOf(normPath(state.doc.path)) < 0) {
      try { await loadDoc(); } catch (eLD0) { }
      if (my && my !== ADOPT.seq) { return; }
    }
    if (!state.doc || !state.doc.displayName) { return; }
    var dumpPath = docFile("markers_live.json");
    var r = await jsx('AU_MARKER_DUMP_TO_FILE("' + dumpPath + '")');
    if (my && my !== ADOPT.seq) { return; }                   // 期间又换了文档，这次作废
    if (String(r).indexOf("OK") !== 0) { dbg("adopt", "fail " + String(r).slice(0, 40)); return; }
    var data = null;
    try { data = JSON.parse(node.fs.readFileSync(dumpPath, "utf8")); } catch (e) {
      dbg("adopt", "readFail"); return;
    }
    if ((data.count || 0) > (data.items || []).length) { dbg("adopt", "truncated"); return; }
    var items = dedupeMarkers(data.items);
    var segs = [];
    var extras = [];
    items.forEach(function (m) {
      var nm = String(m.name || "");
      var st = Number(m.sec) || 0;
      var en = st + Number(m.lenSec || 0);
      if (/^\[[SR]\]/.test(nm)) {
        segs.push({ start: st, end: en, text: nm.replace(/^\[[SR]\]\s*/, ""), dup: nm.charAt(1) === "R" });
      } else if (/^\[B\]/.test(nm)) {
        extras.push({ start: st, end: en, kind: "breath" });
      }
    });
    segs.sort(function (a, b) { return a.start - b.start; });
    extras.sort(function (a, b) { return a.start - b.start; });
    extras = clipExtras(mergeExtras(extras, segs), segs);
    // 纯面板状态（待剪、气口开关）从这份文档自己的快照里套回来。
    // 换文档那一拍 state.doc 可能还是空的（loadDoc 还没跑），此时 key 是空串，快照会配不上、
    // 勾选状态就白丢了 —— 先问 AU 要一次真实路径再查快照。
    var snapKey = segsDocKey(state.doc);
    if (!snapKey) {
      try { await loadDoc(); } catch (eLD) { }
      snapKey = segsDocKey(state.doc);
    }
    var snap = segSnapshotFor(snapKey);
    mergeCutFlags(segs, extras, snap);

    state.segments = segs;
    state.pool = segs.slice();
    state.extra = extras;
    state.synced = segs.length > 0;
    state.active = -1;
    state.activeX = -1;
    renderList();
    if (segs.length) { segsSave(); }
    dbg("adopt", "doc=" + String(LIVE.docId || "").slice(-24) + " segs=" + segs.length
      + " extra=" + extras.length + " snap=" + (snap ? "y" : "n") + " reason=" + reason);
    if (segs.length) {
      log("[换文档] 已按这份文档的标记读出 " + segs.length + " 句，气口 " + extras.length + " 处");
      setStatus("已按标记读出 " + segs.length + " 句", "ok");
    } else {
      log("[换文档] 这份文档时间轴上还没有字幕标记");
      setStatus("这份文档还没有标记，点「识别当前文件」或「恢复字幕标记」", "warn");
    }
  }

  // 从时间轴上已有的 [S]/[R] 标记把字幕列表读回来（只在用户点「恢复字幕标记」时跑）
  async function restoreFromDoc(force) {
    RESTORE.zero = 0;
    if (!node.fs || (state.segments.length && !force)) { return false; }
    var dumpPath = docFile("markers_restore.json");
    var r = await jsx('AU_MARKER_DUMP_TO_FILE("' + dumpPath + '")');
    if (String(r).indexOf("OK") !== 0) { return false; }
    var data = null;
    try { data = JSON.parse(node.fs.readFileSync(dumpPath, "utf8")); } catch (e) { return false; }
    var items = dedupeMarkers(data.items);
    if (items.length !== (data.items || []).length) { dbg("restore", "dedupe " + (data.items || []).length + "->" + items.length); }
    var segs = [];
    var extras = [];
    items.forEach(function (m) {
      var nm = String(m.name || "");
      var st = Number(m.sec);
      var en = st + Number(m.lenSec || 0);
      if (/^\[[SR]\]/.test(nm)) {
        segs.push({ start: st, end: en, text: nm.replace(/^\[[SR]\]\s*/, ""), dup: nm.charAt(1) === "R" });
      } else if (/^\[B\]/.test(nm)) {
        // [G]（间隙）1.2.0 起不再读：时间轴上残留的绿标记直接忽略
        extras.push({ start: st, end: en, kind: "breath" });
      }
    });
    // 时间轴上一条标记都没有（不是导出失败，是 items 真的空）时记一笔：
    // 只有这种情况才敢把快照里的句子补写成标记，否则会写重。
    if (!segs.length && !extras.length) { RESTORE.zero = items.length ? 0 : 1; return false; }
    segs.sort(function (a, b) { return a.start - b.start; });
    extras.sort(function (a, b) { return a.start - b.start; });
    extras = clipExtras(mergeExtras(extras, segs), segs);
    state.segments = segs;
    state.pool = segs.slice();
    state.extra = extras;
    state.synced = segs.length > 0;
    renderList();
    setStatus("已从时间轴恢复 " + segs.length + " 句，气口 " + extras.length + " 处", "ok");
    log("从标记恢复列表：字幕 " + segs.length + " 句，气口 " + extras.length + " 处");
    return true;
  }

  // 手动「恢复字幕标记」：优先读 AU 时间轴上的标记，没有标记再退回上一次的面板快照。
  // 列表非空时不弹原生确认框（CEP 里不可靠），改成「再点一次确认」。
  var RESTORE = { armed: 0, n: 0, zero: 0 };
  async function restoreSubtitles() {
    if (state.busy) { setStatus("正在忙，稍等", "warn"); return; }
    if (!node.fs) { setStatus("没有 Node 环境，无法读标记", "err"); return; }
    if (state.segments.length && !(RESTORE.armed && Date.now() - RESTORE.armed < 3000 && RESTORE.n === state.segments.length)) {
      RESTORE.armed = Date.now();
      RESTORE.n = state.segments.length;
      setStatus("再点一次「恢复字幕标记」确认（会整个替换当前 " + state.segments.length + " 句）", "warn");
      return;
    }
    RESTORE.armed = 0;
    log("[恢复] 开始从时间轴读标记…");
    var got = await restoreFromDoc(true);
    if (got) { return; }
    log("[恢复] 时间轴上没有 [S]/[R] 标记，改用上一次的面板快照");
    if (segsRestore(true)) {
      // 只把列表找回来是不够的：时间轴上空着，列表就成了插件里的孤本，
      // 「以 AU 标记为准」的同步一改时间轴就对不上（而且重载/换机就没了）。
      // 时间轴确实一条标记都没有时才补写，免得把已有的写重。
      if (RESTORE.zero && state.segments.length) {
        log("[恢复] 时间轴上一条标记都没有，把快照里的 " + state.segments.length + " 句补写成标记");
        await doWrite();
        if (state.synced) {
          setStatus("时间轴上没有标记：已从快照恢复 " + state.segments.length + " 句并写回 AU（气口 " + state.extra.length + " 处）", "ok");
        }
      }
      return;
    }
    setStatus("没有可恢复的字幕标记", "warn");
  }

  async function syncFromDoc(opts) {
    opts = opts || {};
    if (ZOMBIE) { return; }
    if (state.busy) { dbg("sync", "skip busy"); return; }
    if (!state.segments.length) {
      // 列表空但时间轴上还有标记（例如刚「清除字幕标记」又在 AU 里按了 Ctrl+Z）：
      // 标记是真相，按标记把列表重建回来。真的没标记就什么都不做。
      var d0 = null;
      try { d0 = await jsxJSON("AU_DOC_INFO2()"); } catch (e0) { d0 = null; }
      if (d0 && Number(d0.markers) > 0) {
        dbg("sync", "noSegs -> adopt " + d0.markers);
        scheduleAdopt("msig", 120);
      } else {
        dbg("sync", "skip noSegs");
      }
      return;
    }
    if (!node.fs) { dbg("sync", "skip noFs"); return; }
    // 面板刚重载时 state 是新的（synced=false），但时间轴上可能已经有标记了：
    // 先试着对一次，能对上就接上自动同步；一句都对不上再当"还没写入"。
    if (!state.synced && Date.now() - (LIVE.tryAt || 0) < 5000) { dbg("sync", "skip unsynced-throttle"); return; }
    LIVE.tryAt = Date.now();
    // 列表里还有未应用的改动（AI 纠错改了正文 / R 键改了标红）：AU 里的标记名还是旧的，
    // 这时按名字配对必然全配不上，会被当成"时间轴已删"整片清空，所以直接跳过。
    if (state.marksDirty) {
      dbg("sync", "skip marksDirty");
      if (!opts.quiet) {
        log("列表有未应用的改动，自动同步先暂停；点「应用标记改动」写回 AU 之后再同步");
        updateApplyButton();
      }
      return;
    }
    var dumpPath = docFile("markers_live.json");
    var tDump = Date.now();
    var r = await jsx('AU_MARKER_DUMP_TO_FILE("' + dumpPath + '")');
    // 记一下整份标记导出的往返耗时：这是「按标记轮询」能不能做快的前提
    dbg("sync", "dump ms=" + (Date.now() - tDump) + " r=" + String(r).slice(0, 24));
    if (r.indexOf("OK") !== 0) {
      dbg("sync", "skip jsxFail " + r);
      if (!opts.quiet) { log("同步失败：" + r); setStatus("同步失败：" + r, "err"); }
      return;
    }
    var data = null;
    try { data = JSON.parse(node.fs.readFileSync(dumpPath, "utf8")); } catch (e) {
      dbg("sync", "skip readFail " + (e && e.message ? e.message : e));
      if (!opts.quiet) { log("同步读取失败：" + (e && e.message ? e.message : e)); }
      return;
    }
    // 导出被截断时绝不能拿半份名单去比对，否则会把后半段句子误判成"时间轴已删"
    var gotN = (data.items || []).length;
    if ((data.count || 0) > gotN) {
      dbg("sync", "skip truncated " + data.count + "/" + gotN);
      log("[!] 标记导出不完整（文档 " + data.count + " 条，只拿到 " + gotN + " 条），跳过本次同步");
      return;
    }
    // 时间轴上同一时间点、同一个名字的标记只认一份：老版本「执行裁剪」之后会（错误地）
    // 把整份标记重写一遍，时间点一模一样、只是叠了一层，于是同名的标记会有 2～4 份，
    // 配对时每份都被当成一句独立的字幕 → 列表出现双倍（用户实测 98 句里一半是叠的）。
    // 这里按「名字 + 起点（毫秒）」去重，时间轴上的多余副本不再进配对。
    var items = dedupeMarkers(data.items);
    if (items.length !== (data.items || []).length) {
      dbg("sync", "dedupe markers " + (data.items || []).length + "->" + items.length);
    }
    // 按"去掉 [S]/[R] 前缀的正文"配对：标红与否只影响颜色，不影响这句在不在时间轴上
    var byName = {};
    items.forEach(function (m) {
      var nm = String(m.name || "").replace(/^\[[SRBG]\]\s*/, "");
      var key = sanitize(nm);
      if (!byName[key]) { byName[key] = []; }
      byName[key].push(m);
    });

    var prev = state.segments.slice();
    // 注意：pool 常常就是 state.segments 本身，下面 seg.start 是"就地改"，
    // prev 里的对象会被一起改掉，所以必须先拍下旧的起点/正文，不能拿对象比。
    var prevStarts = state.segments.map(function (s) { return Number(s.start) || 0; });
    var pool = (state.pool && state.pool.length) ? state.pool : state.segments;
    var kept = [];
    var dropped = 0;
    pool.forEach(function (seg) {
      var bucket = byName[sanitize(seg.text)];
      if (!bucket || !bucket.length) { dropped++; return; }
      var m = bucket.shift();
      seg.start = Number(m.sec);
      seg.end = Number(m.sec) + Number(m.lenSec || 0);
      kept.push(seg);
    });

    // 时间轴上"又出现了"的句子（典型：Ctrl+Z 撤回了一次删除）：标记还在，但列表里
    // 已经没有对应的句子对象了，只能拿标记名当正文把它补回来。只补 [S]/[R] 这两类，
    // [B] 是气口标记，不该变成字幕。
    var restored = 0;
    Object.keys(byName).forEach(function (k) {
      (byName[k] || []).forEach(function (m) {
        if (!/^\[[SR]\]/.test(String(m.name || ""))) { return; }
        var nm = String(m.name || "").replace(/^\[[SRBG]\]\s*/, "");
        var sec = Number(m.sec) || 0;
        // 标红/重复补录（[R]）这一位必须从标记前缀还原，否则补回来的句子会掉色，
        // 下一次写标记时还会被写成普通 cue（用户实测：Ctrl+Z 回来后"标记类型变了"）。
        kept.push({ start: sec, end: sec + Number(m.lenSec || 0), text: sanitize(nm), dup: String(m.name || "").charAt(1) === "R" });
        restored++;
      });
    });
    if (restored) {
      kept.sort(function (a, b) { return (Number(a.start) || 0) - (Number(b.start) || 0); });
    }
    if (!state.synced && kept.length) {
      state.synced = true;
      log("按 AU 标记对上 " + kept.length + " 句，自动同步已接上");
    }

    // 气口在时间轴上也是标记（[B]），跟句子一样锚在音频内容上：剪辑会带走、删掉就消失。
    // [G]（间隙）1.2.0 起不再认，时间轴上残留的绿标记一律忽略。
    var exNew = [];
    Object.keys(byName).forEach(function (k) {
      (byName[k] || []).forEach(function (m) {
        var nm = String(m.name || "");
        if (nm.charAt(1) !== "B") { return; }
        var st = Number(m.sec) || 0;
        exNew.push({ start: st, end: st + Number(m.lenSec || 0), kind: "breath", text: nm.replace(/^\[B\]\s*/, "") });
      });
    });
    exNew.sort(function (a, b) { return a.start - b.start; });
    var exOld = state.extra || [];
    var exKeepOld = false;
    if (!exNew.length && exOld.length) {
      // 时间轴上一个 [B] 都没有（老版本写的标记 / 标记被清过）：不敢拿空表覆盖列表，
      // 保留原样，等用户重新应用一次标记再说。
      dbg("sync", "no breath-markers keep extras=" + exOld.length);
      exKeepOld = true;
    } else {
      // 用户勾上的"要删的气口"（x.cut）跟着内容走：同种类、位置接近就继承标记
      exNew.forEach(function (x) {
        for (var i = 0; i < exOld.length; i++) {
          var o = exOld[i];
          if (o.kind === x.kind && Math.abs((Number(o.start) || 0) - x.start) < 0.15) { x.cut = !!o.cut; break; }
        }
      });
    }
    // 候选 = "落地后会长成什么样"：标记重建 → 同段合并 → 与句子互斥裁剪（贴边让 5ms、<20ms 丢弃）。
    // 必须拿候选去比，不能直接拿原始标记比：原始标记没裁剪，跟已落地的列表永远差几毫秒，
    // 会变成每 4 秒判一次"变了"、列表反复重刷（v8g 第一版就踩了这个坑，日志里 extraChanged 连着刷）。
    var exCand = exKeepOld ? exOld : clipExtras(mergeExtras(exNew, kept), kept);
    var exChanged = (exCand.length !== exOld.length);
    if (!exChanged) {
      for (var i2 = 0; i2 < exCand.length; i2++) {
        var a2 = exCand[i2], b2 = exOld[i2];
        if (!b2 || a2.kind !== b2.kind
          || Math.abs((Number(a2.start) || 0) - (Number(b2.start) || 0)) > 0.001
          || Math.abs((Number(a2.end) || 0) - (Number(b2.end) || 0)) > 0.001) { exChanged = true; break; }
      }
    }

    if (!dropped && !restored && !exChanged && kept.length === prev.length && !opts.force) {
      var same = kept.every(function (s, i) { return Math.abs(s.start - prevStarts[i]) < 0.0005; });
      if (same) { return; }
    }

    if (dropped && !kept.length && prev.length) {
      dbg("sync", "skip noneMatched dropped=" + dropped + " prev=" + prev.length);
      if (!opts.quiet) { setStatus("没有一句能对上标记，可能还没写入就同步了，已跳过", "warn"); log("同步已跳过：0 句匹配"); }
      return;
    }

    state.segments = kept;
    var exFinal = exCand;
    var exGone = exOld.length - exFinal.length;
    state.extra = exFinal;
    // pool 也要跟着收敛：时间轴上已经没有的那几句要真丢掉，否则每次同步都会
    // 重新报一遍"已删 N 句"，列表每 4 秒被重刷一次（实测刷到 2 句还在报 dropped=1）。
    state.pool = kept.slice();
    state.active = -1;
    renderList();
    dbg("sync", "applied kept=" + kept.length + " dropped=" + dropped + " restored=" + restored
      + " extra=" + exFinal.length + (exChanged ? " extraChanged" : "") + " exGone=" + (exGone > 0 ? exGone : 0)
      + " times=" + kept.slice(0, 4).map(function (s) { return s.start; }).join(","));
    var msg = "已同步：保留 " + kept.length + " 句"
      + (dropped ? "，移除 " + dropped + " 句（时间轴已删）" : "")
      + (restored ? "，恢复 " + restored + " 句（标记又出现了）" : "")
      + (exChanged ? "，气口 " + exFinal.length + " 处" + (exGone > 0 ? "（少 " + exGone + " 处）" : "") : "");
    log(msg);
    if (!opts.quiet) { setStatus(msg, dropped ? "warn" : "ok"); }
  }

  // 导出手工校准后的标记，供 tmp/compare_markers.py 对比
  // --- 其它 ---
  function openOutDir() {
    if (!node.cp) { return; }
    try {
      node.cp.exec('explorer.exe "' + OUT_DIR.replace(/\//g, "\\") + '"');
    } catch (e) { }
  }

  function copyLog() {
    var t = $("out").textContent;
    try { CS.setSystemPath; } catch (e) { }
    try {
      var ta = document.createElement("textarea");
      ta.value = t;
      document.body.appendChild(ta);
      ta.select();
      document.execCommand("copy");
      document.body.removeChild(ta);
      setStatus("日志已复制", "ok");
    } catch (e2) { }
  }

  // --- 启动 ---
  // ===== 开发通道（不含自动刷新）=====
  // 面板不再监视源码文件：改 panel.js / index.html / style.css 不会让面板自己 location.reload()。
  // 要换成新代码，点面板右上角「重载面板」（或 窗口 > 扩展 关开一次）——识别/写标记途中不会被自动刷新打断。
  // 这里只保留两件与刷新无关的东西：播放头轮询、out/dev_cmd.txt 调试通道。
  // 调试/自动化入口（ui_cmd.json 通道用）
  // 自动化用：等价于「双击正文 → 输入 txt → 回车」，走的是同一条行内改名路径
  function renameTo(i, txt) {
    startRename(i);
    var row = null;
    try { row = document.querySelector('.seg[data-si="' + i + '"]'); } catch (eR) { }
    if (!row) { return "no_row"; }
    var inp = row.querySelector("input.rename");
    if (!inp) { return "no_input"; }
    inp.value = String(txt == null ? "" : txt);
    inp.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    return "ok";
  }

  window.__au = {
    renameTo: renameTo,
    // 自动化测试用：点一下面板上的某个按钮
    clickEl: function (id) { var el = $(id); if (!el) { return "no el " + id; } el.click(); return "ok"; },
    // 自动化测试用：连按 N 次「切换标红」（复现手速太快）
    stressToggle: function (i, n) {
      var idx = Number(i) || 0, cnt = Math.max(1, Number(n) || 1);
      for (var k = 0; k < cnt; k++) { toggleDup(idx); }
      return cnt;
    },
    toggleDup: toggleDup, replaceOneMarker: replaceOneMarker, applyMarks: applyMarks,
    state: function () { return state; },
    // 调试：改一句正文并触发自动写回（自动化测试 auto-apply 用）
    debugEdit: function (i, txt) {
      var s = state.segments[i]; if (!s) { return "ERR no row"; }
      s.text = String(txt); renderList();
      state.marksDirty = true; scheduleAutoApply(80);
      return "queued";
    }
  };

  function startDevChannel() {
    if (!node.fs || !node.fs.statSync) { return; }
    // 播放头轮询不挂在 rAF 上（rAF 要等第一次高亮变化才会启动）
    setInterval(function () { try { pollLivePlayhead(); } catch (eP) { } }, 40);

    setInterval(function () {
      try {
        // 僵尸页面不碰开发通道：它的 evalScript 回调永远不回来，
        // 会把命令吃掉却不写结果（实测「命令消失、没有 dev_result.txt」就是它干的）。
        if (ZOMBIE) { return; }
        // 开发通道：out/dev_cmd.txt 里的任意 JSX 会被执行，结果写进 out/dev_result.txt
        try {
          var dc = OUT_DIR + "/dev_cmd.txt";
          if (node.fs.existsSync(dc)) {
            var cmd = node.fs.readFileSync(dc, "utf8");
            node.fs.unlinkSync(dc);
            jsx(cmd).then(function (res) {
              try { node.fs.writeFileSync(OUT_DIR + "/dev_result.txt", String(res), "utf8"); } catch (eW) { }
            }).catch(function (eX) {
              try { node.fs.writeFileSync(OUT_DIR + "/dev_result.txt", "ERR " + eX, "utf8"); } catch (eW2) { }
            });
          }
        } catch (eDev) { }
        // UI 调试通道（自动化测试用）：out/ui_cmd.json {ts, fn, args} -> 执行 window.__au[fn]，结果写 out/ui_res.json
        try {
          var uc = OUT_DIR + "/ui_cmd.json";
          if (node.fs.existsSync(uc)) {
            var rawUi = node.fs.readFileSync(uc, "utf8");
            node.fs.unlinkSync(uc);
            var reqUi = JSON.parse(rawUi);
            Promise.resolve().then(function () {
              var box = window.__au || {};
              var f = box[reqUi.fn];
              if (typeof f !== "function") { throw new Error("no such fn: " + reqUi.fn); }
              return f.apply(box, reqUi.args || []);
            }).then(function (rUi) {
              try { node.fs.writeFileSync(OUT_DIR + "/ui_res.json", JSON.stringify({ ts: reqUi.ts, ok: true, result: rUi === undefined ? null : rUi }), "utf8"); } catch (eW3) { }
            }).catch(function (eUi2) {
              try { node.fs.writeFileSync(OUT_DIR + "/ui_res.json", JSON.stringify({ ts: reqUi.ts, ok: false, err: String(eUi2 && eUi2.message ? eUi2.message : eUi2) }), "utf8"); } catch (eW4) { }
            });
          }
        } catch (eUi) { }
      } catch (e) { }
    }, 1500);
  }

  async function init() {
    $("segs").addEventListener("mousedown", onListDown);
    // 心跳：证明当前跑的是哪一版面板脚本（iid = 每次加载随机生成，用来区分不同页面实例）
    var IID = String(Date.now()).slice(-6) + "-" + Math.random().toString(36).slice(2, 5);
    try {
      if (node.fs) {
        if (!node.fs.existsSync(OUT_DIR)) { node.fs.mkdirSync(OUT_DIR, { recursive: true }); }
        node.fs.writeFileSync(OUT_DIR + "/panel_owner.json", JSON.stringify({ iid: IID, t: Date.now() }), "utf8");
        node.fs.writeFileSync(OUT_DIR + "/panel_alive.txt", "v9w " + String(new Date()) + " iid=" + IID, "utf8");
        setInterval(function () {
          try {
            var own = JSON.parse(node.fs.readFileSync(OUT_DIR + "/panel_owner.json", "utf8"));
            if (own && own.iid && own.iid !== IID) {
              if (!ZOMBIE) { ZOMBIE = true; }
              return;
            }
          } catch (eO) { }
          try {
            node.fs.writeFileSync(OUT_DIR + "/panel_alive.txt",
              "v9w " + String(new Date()) + " iid=" + IID +
              " busy=" + (state.busy ? 1 : 0) + " bar=" + (BAR.on && BAR.proc ? 1 : 0) +
              " play=" + (state.playing ? 1 : 0) +
              " lp=" + (LP.pos == null ? "-" : Number(LP.pos).toFixed(2)) +
              " age=" + (LP.fresh ? (Date.now() - LP.fresh) : -1) +
              " dur=" + (Number(state.dur || 0)).toFixed(3) + " gen=" + LIVE.gen +
              " sy=" + (state.synced ? 1 : 0) +
              " jsxq=" + JSXQ.inflight + " jsxs=" + JSXQ.slow, "utf8");
          } catch (eH) { }
          // 面板内部状态的机器可读快照（排查"为什么不跟随/为什么不同步"时直接看这个）
          try {
            node.fs.writeFileSync(OUT_DIR + "/panel_state.json", JSON.stringify({
              t: Date.now(), iid: IID,
              synced: state.synced ? 1 : 0,
              marksDirty: state.marksDirty ? 1 : 0,
              busy: state.busy ? 1 : 0, segs: state.segments.length,
              extra: (state.extra || []).length, dur: Number(state.dur || 0),
              gen: LIVE.gen,
              msig: LIVE.msig || "", msigHit: LIVE.msigFull || 0,
              jsxq: JSXQ.inflight, jsxSlow: JSXQ.slow, docPollBusy: DOCP.busy ? 1 : 0,
              applyScheduled: !!AUTO_APPLY_T,
              applying: APPLYING ? 1 : 0, active: state.active, activeX: state.activeX,
              focus: (document.activeElement && document.activeElement.tagName || "")
            }), "utf8");
          } catch (eS) { }
        }, 2000);
      }
    } catch (eHeart) { }

    window.onerror = function (msg, src, line) {
      try {
        if (node.fs) { node.fs.appendFileSync(OUT_DIR + "/panel_error.txt", String(new Date()) + " " + msg + " @" + src + ":" + line + "\n", "utf8"); }
      } catch (e) { }
    };

    PY = resolvePython();

    if (ROOT_FALLBACK) {
      log("[!] 没读到安装路径（js/root.js 缺失或为空），已按面板位置回退：" + ROOT);
      log("    识别需要插件根下的 asr 目录与外置语音识别模型包，请重新运行 install.bat 并在设置里接入模型包。");
    }

    // 先读设置（模型目录可能被改过），再决定引擎下拉里是否保留全精度：没有就隐藏，避免选到必失败的选项
    loadSettings();
    applyModelPaths();
    try { refreshEngineOptions(false); } catch (eQ) { log("[!] 引擎检测失败：" + eQ); }
    bindSettings();
    var bClean = $("btnCleanNow");
    if (bClean) { bClean.addEventListener("click", function () { runCleanup(true); }); }
    scheduleCleanup();
    // 模型目录三个输入框：改一个就立刻重算路径并刷新引擎列表
    ["inpPackRoot"].forEach(function (id) {
      var el = $(id);
      if (!el) { return; }
      var sync = function () { applyModelPaths(); refreshEngineOptions(true); };
      el.addEventListener("input", sync);
      el.addEventListener("change", sync);
    });
    var picks = document.querySelectorAll(".path-row .pick");
    for (var pi = 0; pi < picks.length; pi++) {
      (function (btn) {
        btn.addEventListener("click", function () { pickDir(btn.getAttribute("data-target")); });
      })(picks[pi]);
    }

    var host = CS.getHostEnvironment();
    if (host) {
      var ver = (host.appVersion ? host.appVersion : "") + " / CSXS " + (host.cefVersion || "");
      $("host").textContent = "Audition " + ver;
    }

    on("btnASR", runASR);
    // 1.2.7：没有「应用标记改动」按钮了，写回由 scheduleAutoApply() 自动触发
    on("btnAI", aiReview);
    var scrAI = $("inpScript");
    if (scrAI) {
      scrAI.addEventListener("input", updateAIButton);
      scrAI.addEventListener("change", updateAIButton);
    }
    updateAIButton();
    on("btnCut", function () { executeCuts(); });
    on("btnRestore", restoreSubtitles);

    on("btnMarkD", function () { markAllDup(); });
    on("btnMarkB", function () { markAllExtras(); });
    on("btnSettings", function () { toggleSettings(true); });
    on("btnBack", function () { toggleSettings(false); });
    on("btnClear", clearMarkers);
    on("btnOut", openOutDir);
    on("btnCopy", copyLog);
    on("btnReload", function () { location.reload(); });
    on("btnCheckModels", checkModels);
    on("btnWarmSpx", warmSpxModel);
    refreshSpxWarmUI();
    setInterval(function () { try { refreshSpxWarmUI(); } catch (eW) { } }, 2500);

    // --- 书签条接线 ---
    var chkBar = $("chkBar");
    if (chkBar) {
      chkBar.addEventListener("change", function () {
        if (chkBar.checked) { barStart(); } else { barStop(); }
      });
      if (chkBar.checked) { barStart(); }
    }
    ["inpBarFont", "inpBarAlpha"].forEach(function (id) {
      var el = $(id);
      if (!el) { return; }
      var sync = function () {
        if (!BAR.proc) { return; }
        var st = barStyle();
        barWrite({ cmd: "style", font: st.font, h: st.h, alpha: st.alpha, dy: st.dy });
      };
      el.addEventListener("input", sync);
      el.addEventListener("change", sync);
    });
    on("btnBarUp", function () { barNudgeUI(-3); });
    on("btnBarDown", function () { barNudgeUI(3); });
    on("btnBarReset", barReset);
    on("btnBarRecal", recalMem);


    // 面板重载/关闭时一定要把书签条进程收掉，否则会留下一条没人管的条子
    window.addEventListener("beforeunload", function () {
      if (BAR.proc) { barStop(); }
    });

    // 时间轴上删掉音频后，AU 会删掉对应标记；这里定时把列表对齐
    if (window.setInterval) {
      // 书签条的视图参数由 pollLivePlayhead 顺手发（40ms 轮询里节流到 5 次/秒）

      // 实时状态：选区/时长/编辑事件（au_live.py 写 out/state.txt，300ms 轮询）
      liveStart();
      setInterval(liveTick, 300);
      liveTick();

      // 这趟轮询同时负责「标记指纹」比对，所以不能因为面板被遮住/最小化就停：
      // 只跳过忙的时候，document.hidden 不再拦（被遮挡时 CEP 照常执行 JSX）。
      var docPoll = function (tok) {
        if (tok !== DOCPOLL.seq) { return; }   // 换周期后旧链自然退场，不会两条链一起跑
        DOCPOLL.t = window.setTimeout(function () { docPoll(tok); }, syncMs());
        try {
          if (state.busy || DOCP.busy) { return; }
          DOCP.busy = true;
          jsxJSON("AU_DOC_INFO2()").then(function (d) {
            DOCP.busy = false;          // 先解锁：后面任何异常都不能让它永远卡住
            if (!d || d.playhead == null || !d.sampleRate) { return; }
            var t = Number(d.playhead) / Number(d.sampleRate);
            if (d.duration && d.sampleRate) {
              var jd = Number(d.duration) / Number(d.sampleRate);
              // JSX 是活动文档的权威时长；内存读数只负责「更快发现变化」，
              // 两者最后要收敛到同一个值（差 20ms 以内就不动，免得来回打架）。
              state.durJsxAt = Date.now();   // 记一下：这个时长刚从 JSX（权威值）来
              if (Math.abs(jd - Number(state.dur || 0)) > 0.02) {
                state.dur = jd;
                var eld = $("docDur");
                if (eld) { eld.textContent = fmtTime(jd); }
              }
            }
            state.sr = Number(d.sampleRate);
            liveWriteDoc(d);      // 让服务随时能拿到权威时长（800 ms 节流）
            // 标记指纹：这趟调用本来就在跑，指纹不额外花一次往返。
            // 指纹变了 = 时间轴真的变了（剪切/粘贴/撤销/拖拽标记/等长替换…），
            // 不依赖「历史记录」面板可见，也不依赖时长变化，所以比像素监视稳。
            if (d.msig) {
              var sigNow = String(d.msig);
              // 只按 docId（路径 + 显示名）判断「换没换文档」。d.docKey 里还拼了时长，
              // 一剪音频时长就变 —— 以前拿它比，等于每次剪完都当成「换文档」把指纹重置掉，
              // 指纹永远触发不了同步，只能等 12 秒那条兜底（这就是 100 ms 也不跟手的原因）。
              var idNow = String(d.docId || d.docKey || "");
              if (LIVE.msig == null || idNow !== String(LIVE.docId || "")) {
                LIVE.msig = sigNow;
                LIVE.docId = idNow;
                dbg("msig", "reset doc=" + idNow);
                scheduleAdopt("doc");
              } else if (sigNow !== LIVE.msig) {
                // 只有真的排上同步才吃掉这次的指纹：否则（正忙 / 刚写完标记在冷却）
                // 指纹会被记住却不同步，这一次改动就丢了，只能等 12 秒兜底。
                var coolMs = 1500;
                if (state.segments.length && !state.busy &&
                    Date.now() - (state.markWriteAt || 0) > coolMs) {
                  LIVE.msig = sigNow;
                  LIVE.msigFull++;
                  dbg("msig", "changed -> scheduleSync " + sigNow);
                  scheduleSync(150);
                }
              }
            }
            notePlayhead(t);
            if (!state.playing) { return; }   // 自动滚动只在播放时生效
            var cb = $("chkFollow");
            if (!cb || !cb.checked) { return; }
            if (!state.segments.length && !(state.extra || []).length) { return; }
            followPlayhead(t);
          });
        } catch (e) { }
      };
      DOCPOLL.seq = 1;
      docPoll(DOCPOLL.seq);
      // 改「同步周期」时立刻按新周期重排（不用等上一拍走完）
      DOCPOLL.kick = function () {
        if (DOCPOLL.t) { window.clearTimeout(DOCPOLL.t); DOCPOLL.t = 0; }
        DOCPOLL.seq = (DOCPOLL.seq || 0) + 1;
        dbg("sync", "period -> " + syncMs() + " ms");
        docPoll(DOCPOLL.seq);
      };

      // 兜底同步：正常情况下「标记指纹」按设置的同步周期（默认 220 ms）一比就能立刻触发（scheduleSync），
      // 这条只是万一指纹没对上时的保险，12 秒一次足够，别每 4 秒白转一遍 dump。
      setInterval(function () {
        try {
          if (state.busy || document.hidden) { return; }
          syncFromDoc({ quiet: true });
        } catch (e) { }
      }, 12000);
    }

    // 字幕列表键盘导航：↑/↓ 逐句定位，Enter 播放该句，空格 播放/停止
    document.addEventListener("keydown", function (ev) {
      var pg = $("pageSettings");
      if (pg && pg.classList.contains("on")) {
        if (ev.key === "Escape") { toggleSettings(false); }
        return;
      }
      var tag = (ev.target && ev.target.tagName || "").toLowerCase();
      if (tag === "input" || tag === "textarea" || tag === "select") { return; }
      if (!state.segments.length) { return; }
      var k = ev.key;
      if (k === "ArrowDown" || k === "ArrowUp") {
        ev.preventDefault();
        var step = (k === "ArrowDown") ? 1 : -1;
        var next = (state.active < 0)
          ? (step > 0 ? 0 : state.segments.length - 1)
          : Math.max(0, Math.min(state.segments.length - 1, state.active + step));
        state.active = next;
        renderList();
        userJump(state.segments[next]);
      } else if (k === "Enter" && state.active >= 0) {
        ev.preventDefault();
        jumpTo(state.segments[state.active], true);
      } else if (k === "r" || k === "R") {
        if (state.active >= 0) { ev.preventDefault(); toggleDup(state.active); }
      } else if (k === "x" || k === "X" || k === "Delete" || k === "Backspace") {
        if (state.activeX >= 0) { ev.preventDefault(); toggleCutExtra(state.activeX); }
        else if (state.active >= 0) { ev.preventDefault(); toggleCut(state.active); }
      } else if (k === " ") {
        ev.preventDefault();
        toggleTransport();
      } else if (k === "Escape") {
        ev.preventDefault();
        state.playing = false;
        jsx("AU_STOP()").then(function (r) { log("[transport] " + r); });
      }
    });

    // CEP 只在扩展首次加载时执行 ScriptPath，改完 jsx 必须显式 evalFile 才会生效
    try {
      var extPath = CS.getSystemPath(SystemPath.EXTENSION);
      if (extPath) {
        var jsxPath = extPath.split(String.fromCharCode(92)).join("/") + "/jsx/probe.jsx";
        var rl = await jsx('$.evalFile(new File("' + jsxPath + '"))');
        log("[jsx] " + (rl || "loaded") + " <- " + jsxPath);
      }
    } catch (eL) { log("[jsx] fail " + eL); }

    await loadDoc();
    renderList();
    setStatus("就绪", "ok");
    startDevChannel();
  }

  window.addEventListener("load", init);
  
})();
      try { refreshSpxWarmUI(); } catch (eR) { }
