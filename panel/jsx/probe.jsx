// AU Subtitle Helper - ExtendScript library
// NOTE: keep this file ASCII-only. ExtendScript may decode .jsx with the system
// codepage, and non-ASCII bytes can break parsing on zh-CN Windows.
//
// Restored 2026-11-05 from the live ExtendScript engine (function sources) after the
// file was lost; behaviour is identical, comments between functions may differ.

var AU_PROBE_VERSION = "0.1.0";
var AU_MAX_ITEMS = 300;
var AU_MAX_STR = 200;
var AU_MAX_ARR = 5000;

function _auEsc(s) {
    s = String(s);
    var out = "";
    for (var i = 0; i < s.length; i++) {
        var c = s.charAt(i);
        var code = s.charCodeAt(i);
        if (c === "\\") { out += "\\\\"; }
        else if (c === "\"") { out += "\\\""; }
        else if (c === "\n") { out += "\\n"; }
        else if (c === "\r") { out += "\\r"; }
        else if (c === "\t") { out += "\\t"; }
        else if (code < 32) { out += " "; }
        else { out += c; }
    }
    return "\"" + out + "\"";
}

function _auJ(v, depth) {
    depth = depth || 0;
    if (v === null) { return "null"; }
    if (v === undefined) { return "\"<undefined>\""; }
    var t = typeof v;
    if (t === "number") { return isFinite(v) ? String(v) : "null"; }
    if (t === "boolean") { return v ? "true" : "false"; }
    if (t === "string") { return _auEsc(v); }
    if (t === "function") { return "\"<function>\""; }
    if (depth > 5) { return "\"<deep>\""; }

    var i, parts = [];
    if (v instanceof Array) {
        var n = v.length > AU_MAX_ARR ? AU_MAX_ARR : v.length;
        for (i = 0; i < n; i++) { parts.push(_auJ(v[i], depth + 1)); }
        if (v.length > AU_MAX_ARR) { parts.push("\"<truncated>\""); }
        return "[" + parts.join(",") + "]";
    }
    for (var k in v) {
        try {
            if (typeof v[k] === "function") { continue; }
            parts.push(_auEsc(k) + ":" + _auJ(v[k], depth + 1));
        } catch (e) { /* skip unreadable member */ }
    }
    return "{" + parts.join(",") + "}";
}

function _auCtorName(o) {
    try {
        if (o.constructor && o.constructor.name) { return String(o.constructor.name); }
    } catch (e) { }
    return "";
}

function _auWriteFile(filePath, text) {
    try {
        var f = new File(filePath);
        f.encoding = "UTF-8";
        f.open("w");
        f.write(text);
        f.close();
        return true;
    } catch (e) {
        return false;
    }
}

function _auReadFile(filePath) {
    try {
        var f = new File(filePath);
        if (!f.exists) { return null; }
        f.encoding = "UTF-8";
        f.open("r");
        var t = f.read();
        f.close();
        return t;
    } catch (e) {
        return null;
    }
}

function _auActiveDoc() {
    try { return app.activeDocument; } catch (e) { return null; }
}

function _auSetPlayhead(d, target) {
    // playheadPosition is a writable property; setPlayheadPosition() does NOT
    // exist on WaveDocument (the DLL class has it, the script layer does not).
    //
    // Audition keeps TWO indicators: the solid current-time indicator and a
    // translucent "preview" one. A write that lands while the document is not
    // front-most, or while the transport is still spinning down, only moves the
    // preview. So: activate the document, write, read back, and retry a few
    // times until the value really sticks.
    try { d.activate(); } catch (e0) { }

    // While the transport is rolling, Audition IGNORES playhead writes: the
    // solid indicator stays put and only the translucent preview moves. Pause
    // first (guarded: pause() is a toggle, so only when actually rolling).
    try {
        if (_auIsPlaying()) {
            app.transport.pause();
            $.sleep(180);
        }
    } catch (e5) { }

    var err = "";
    var now = -1;
    var stopped = false;
    for (var attempt = 0; attempt < 4; attempt++) {
        var bad = "";
        try {
            d.playheadPosition = target;
        } catch (e) {
            bad = String(e && e.message ? e.message : e);
            try {
                d.setPlayheadPosition(target);
                bad = "";
            } catch (e2) {
                bad = bad + " / " + String(e2 && e2.message ? e2.message : e2);
            }
        }
        if (bad) { err = bad; } else { err = ""; }
        now = -1;
        try { now = Number(d.playheadPosition); } catch (e3) { }
        if (!err && now >= 0 && Math.abs(now - target) <= 2) {
            return "OK " + String(now);
        }
        // After playback has been started once, a paused transport still refuses
        // playhead writes (only the translucent preview moves). stop() puts the
        // transport back into the idle state where writes are accepted again.
        if (attempt === 0) {
            try {
                if (!_auIsPlaying()) {
                    app.transport.stop();
                    stopped = true;
                    $.sleep(200);
                    try { d.activate(); } catch (e7) { }
                }
            } catch (e8) { }
        }
        try { $.sleep(120); } catch (e4) { }
    }
    if (err) { return "ERR seek: " + err + " (stopped=" + stopped + ")"; }
    return "ERR seek: stuck at " + String(now) + " wanted " + String(target)
        + " (stopped=" + stopped + ", dur=" + String(d.duration) + ")";
}

function AU_SEEK(seconds) {
    var d = _auActiveDoc();
    if (!d) { return "ERR no activeDocument"; }
    return _auSetPlayhead(d, Math.round(Number(seconds) * d.sampleRate));
}

function _auMarkerSig(d) {
    var mm = d.markers;
    var n = mm.length;
    var h = 5381;
    for (var i = 0; i < n; i++) {
        var mk = mm[i];
        var s = String(mk.name) + "|" + String(Math.round(Number(mk.start) || 0)) + "|" + String(Math.round(Number(mk.duration) || 0));
        for (var k = 0; k < s.length; k++) {
            h = (h * 31 + s.charCodeAt(k)) % 2147483647;
        }
        h = (h * 31 + i) % 2147483647;
    }
    return n + ":" + h.toString(36);
}

function AU_DOC_INFO2() {
    var d = _auActiveDoc();
    if (!d) { return "ERR no activeDocument"; }
    var o = {};
    try { o.displayName = String(d.displayName); } catch (e1) { }
    try { o.path = String(d.path); } catch (e2) { }
    try { o.duration = d.duration; } catch (e3) { }
    try { o.sampleRate = d.sampleRate; } catch (e4) { }
    try { o.markers = d.markers.length; } catch (e5) { }
    try { o.dirty = d.dirty ? true : false; } catch (e7) { }
    try { o.playhead = d.playheadPosition; } catch (e8) { }
    try { o.ctor = _auCtorName(d); } catch (e6) { }
    // Marker fingerprint: count + rolling hash over (name, start, duration).
    // The panel polls AU_DOC_INFO2 every 220 ms anyway, so this costs no extra
    // round trip and gives a window-independent "did the timeline change?" signal
    // (works even when the History panel is covered by another window).
    try { o.msig = _auMarkerSig(d); } catch (e9) { o.msig = ""; }
    try { o.docKey = String(o.path || "") + "#" + String(o.displayName || "") + "#" + String(o.duration || 0); } catch (e10) { o.docKey = ""; }
  try { o.docId = String(o.path || "") + "#" + String(o.displayName || ""); } catch (e11) { o.docId = ""; }
    return _auJ(o);
}

function AU_SUB_WRITE(tsvPath, prefix) {
    var d = _auActiveDoc();
    if (!d) { return "ERR no activeDocument"; }
    var txt = _auReadFile(tsvPath);
    if (txt === null) { return "ERR cannot read " + tsvPath; }

    prefix = prefix || "";
    var sr = d.sampleRate;
    var lines = txt.split(/\r?\n/);
    var n = 0;
    var errs = "";

    for (var i = 0; i < lines.length; i++) {
        var line = lines[i];
        if (!line) { continue; }
        var parts = line.split("\t");
        if (parts.length < 3) { continue; }
        var start = parseFloat(parts[0]);
        var end = parseFloat(parts[1]);
        var rest = parts.slice(2);
        var kindCode = "0";
        if (rest.length >= 2 && /^[0-3]$/.test(rest[0])) {
            kindCode = rest[0];
            rest = rest.slice(1);
        }
        var text = rest.join(" ");
        if (!isFinite(start)) { continue; }
        var lenS = (isFinite(end) && end > start) ? Math.round((end - start) * sr) : 0;
        var nm, tp;
        if (kindCode === "1") { nm = "[R] " + text; tp = "subclip"; }
        else if (kindCode === "2") { nm = "[B] " + text; tp = "track"; }
        else { nm = prefix + text; tp = "cue"; }
        try {
            var ok = d.addMarker(Math.round(start * sr), lenS, nm, tp, "");
            if (ok === false) { errs += (i + 1) + ":false "; } else { n++; }
        } catch (e) {
            errs += (i + 1) + ":" + String(e && e.message ? e.message : e) + " ";
        }
    }

    return "OK markers=" + n + " total=" + (d.markers ? d.markers.length : -1) + (errs ? " | errs " + errs : "");
}


// add one marker (realtime recolor): 35079 deletes the old one, add again in place
function AU_MARK_ADD(startSec, endSec, name, type) {
    var d = _auActiveDoc();
    if (!d) { return "ERR no activeDocument"; }
    var sr = d.sampleRate;
    var st = Number(startSec), en = Number(endSec);
    if (!isFinite(st)) { return "ERR bad start"; }
    var lenS = (isFinite(en) && en > st) ? Math.round((en - st) * sr) : 0;
    var ok = d.addMarker(Math.round(st * sr), lenS, String(name), String(type || "cue"), "");
    var n = d.markers ? d.markers.length : -1;
    return (ok === false ? "ERR add" : "OK") + " markers=" + n;
}


function AU_MARKER_DUMP_TO_FILE(filePath) {
    var d = _auActiveDoc();
    if (!d) { return "ERR no activeDocument"; }
    var sr = d.sampleRate;
    var ms = d.markers;
    var out = [];
    for (var i = 0; i < ms.length && i < 5000; i++) {
        var m = ms[i];
        var o = {};
        try { o.i = i; } catch (e0) { }
        try { o.name = String(m.name); } catch (e1) { }
        try { o.start = m.start; } catch (e2) { }
        try { o.type = String(m.type); } catch (e3) { }
        try { o.len = m.length; } catch (e4) { }
        try { o.sec = Math.round(m.start / sr * 1000) / 1000; } catch (e5) { }
        try { o.lenSec = Math.round(m.length / sr * 1000) / 1000; } catch (e6) { }
        out.push(o);
    }
    var ok = _auWriteFile(filePath, _auJ({ sr: sr, count: ms.length, items: out }));
    return (ok ? "OK" : "ERR write") + " n=" + out.length + " path=" + String(filePath);
}

function AU_MARKER_DUMP() {
    var d = _auActiveDoc();
    if (!d) { return "ERR no activeDocument"; }
    var out = [];
    var ms = d.markers;
    for (var i = 0; i < ms.length && i < 40; i++) {
        var m = ms[i];
        var o = {};
        try { o.i = i; } catch (e0) { }
        try { o.name = String(m.name); } catch (e1) { }
        try { o.start = m.start; } catch (e2) { }
        try { o.type = String(m.type); } catch (e3) { }
        try { o.len = m.length; } catch (e4) { }
        try { o.sec = Math.round(m.start / d.sampleRate * 1000) / 1000; } catch (e5) { }
        out.push(o);
    }
    return _auJ({ sr: d.sampleRate, count: ms.length, items: out });
}


function AU_EXPORT_DOC(filePath) {
    var d = _auActiveDoc();
    if (!d) { return "ERR no activeDocument"; }
    var p = String(filePath).split(String.fromCharCode(92)).join("/");
    var note = "";
    try {
        var res = d.exportDocument(p);
        if (res) {
            try { if (res.error) { note = " error=" + String(res.error); } } catch (e1) { }
            try { if (res.errorMessage) { note = note + " msg=" + String(res.errorMessage); } } catch (e2) { }
        }
    } catch (e3) {
        return "ERR export: " + String(e3);
    }
    var f = new File(p);
    return "OK exists=" + String(f.exists) + " size=" + String(f.length) + note;
}

function _auIsPlaying() {
    // Audition has no isPlaying flag exposed to scripts, and play()/pause() are
    // TOGGLES: calling pause() while already paused STARTS playback. So probe by
    // sampling the playhead twice.
    var d = _auActiveDoc();
    if (!d) { return false; }
    var a = -1;
    try { a = Number(d.playheadPosition); } catch (e1) { return false; }
    try { $.sleep(140); } catch (e2) { }
    var b = -1;
    try { b = Number(d.playheadPosition); } catch (e3) { return false; }
    var moved = Math.abs(b - a);
    var thr = 0.05 * (d.sampleRate || 48000);
    return moved >= thr;
}

function AU_PLAY() {
    try {
        var t = app.transport;
        if (!t) { return "ERR no transport"; }
        if (_auIsPlaying()) { return "OK play (already)"; }
        t.play();
        return "OK play";
    } catch (e) {
        return "ERR play: " + String(e);
    }
}

function AU_STOP() {
    try {
        var t = app.transport;
        if (!t) { return "ERR no transport"; }
        var d = _auActiveDoc();
        var keep = -1;
        try { keep = Number(d.playheadPosition); } catch (e1) { }
        t.stop();
        if (keep >= 0 && d) {
            try { $.sleep(120); } catch (e2) { }
            try { d.playheadPosition = keep; } catch (e3) { }
        }
        return "OK stop";
    } catch (e) {
        return "ERR stop: " + String(e);
    }
}

function AU_TOGGLE() {
    try {
        var t = app.transport;
        if (!t) { return "ERR no transport"; }
        if (_auIsPlaying()) {
            t.pause();
            return "OK pause";
        }
        t.play();
        return "OK play";
    } catch (e) {
        return "ERR toggle: " + String(e);
    }
}

function AU_PAUSE() {
    try {
        var t = app.transport;
        if (!t) { return "ERR no transport"; }
        // pause() is a toggle in Audition: only call it when it is really rolling,
        // otherwise we would start playback instead of stopping it.
        if (!_auIsPlaying()) { return "OK pause (noop)"; }
        t.pause();
        return "OK pause";
    } catch (e) {
        return "ERR pause: " + String(e);
    }
}

function AU_SEEK_MARKER(seconds) {
    var d = _auActiveDoc();
    if (!d) { return "ERR no activeDocument"; }
    var sr = d.sampleRate;
    var target = Math.round(Number(seconds) * sr);
    var moved = _auSetPlayhead(d, target);
    if (moved.indexOf("ERR") === 0) { return "ERR seek: " + moved; }
    var arr = d.markers || [];
    for (var i = 0; i < arr.length; i++) {
        try {
            if (Math.abs(Number(arr[i].start) - target) < 2) {
                return "OK marker=" + String(arr[i].name) + " start=" + String(arr[i].start);
            }
        } catch (e2) { }
    }
    return "OK marker=none";
}



