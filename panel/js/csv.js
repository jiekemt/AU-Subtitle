// panel/js/csv.js —— 打标清单（.markers.csv）生成器。
// 单独成文件的目的：面板和 transcribe.py 以前各写一份，两份要逐字节对齐（曾经手工校过
// 一次「同输入 md5 相同」），维护起来太容易走偏；1.2.0 起只留这一份实现，
// 识别过程不再写 csv，面板按当前列表写（气口也才齐全）。
// 格式与 AU 自己的「文件 > 导出 > 标记」完全一致：UTF-8 BOM、CRLF、制表符分隔，六列
// Name / Start / Duration / Time Format / Type / Description，时间写 m:ss.mmm（decimal）。
// 类型：Cue=[S] 字幕句、Subclip=[R] 重复补录、Track=[B] 气口（1.2.0 起不再有 Cart/间隙）。
var AUCSV = (function () {
  // 单元格转义：含制表符/引号/换行才加引号
  function cell(v) {
    var s = (v === null || v === undefined) ? "" : String(v);
    if (/[\t"\r\n]/.test(s)) { return "\"" + s.replace(/"/g, "\"\"") + "\""; }
    return s;
  }

  // AU 的时间写法：m:ss.mmm（分钟不进位成小时，如 0:00.110 / 1:31.569）
  function ts(sec) {
    var v = Math.max(0, Number(sec) || 0);
    var m = Math.floor(v / 60);
    var s = v - m * 60;
    return m + ":" + ((s < 10 ? "0" : "") + s.toFixed(3));
  }

  function row(name, start, dur, type) {
    return [name, ts(start), ts(dur), "decimal", type, ""].map(cell).join("\t");
  }

  // segs: [{start,end,text,dup}]；extra: [{start,end,kind:"breath",text}]
  // clean: 面板的 sanitize()（去掉换行/制表符、压缩空白），由调用方传进来，避免两份实现
  function build(segs, extra, clean) {
    var san = clean || function (t) { return String(t || "").replace(/[\r\n\t]+/g, " ").replace(/\s+/g, " ").trim(); };
    var rows = [];
    (segs || []).forEach(function (s, i) {
      rows.push({
        start: Number(s.start) || 0,
        order: i,
        name: (s.dup ? "[R] " : "[S] ") + san(s.text),
        type: s.dup ? "Subclip" : "Cue",
        dur: Math.max(0, (Number(s.end) || 0) - (Number(s.start) || 0))
      });
    });
    (extra || []).forEach(function (x, j) {
      // 只写气口：1.2.0 起没有间隙（老快照里残留的 kind "gap" 一律丢掉）
      if (x && x.kind && x.kind !== "breath") { return; }
      var dur = (Number(x.end) || 0) - (Number(x.start) || 0);
      if (!(dur > 0.01)) { return; }
      var label = san(x.text) || ("气口 " + dur.toFixed(2) + "s");
      rows.push({
        start: Number(x.start) || 0,
        order: 100000 + j,
        name: "[B] " + label,
        type: "Track",
        dur: dur
      });
    });
    rows.sort(function (a, b) { return (a.start - b.start) || (a.order - b.order); });
    var lines = ["Name\tStart\tDuration\tTime Format\tType\tDescription"];
    rows.forEach(function (r) { lines.push(row(r.name, r.start, r.dur, r.type)); });
    return { csv: "\ufeff" + lines.join("\r\n") + "\r\n", count: rows.length };
  }

  return { cell: cell, ts: ts, build: build };
})();
