"""Ask a large language model (DeepSeek) to proof-read a transcript against a script.

两步走：
  1) 文本校对：把识别文本里的同音字按标准文稿改回来（只改字，不动时间戳）；
  2) 判重：先用相似度挑出「候选对」（A 较早、B 较晚），再让模型逐对判断
     B 是不是 A 的**重录**。方向由代码保证 —— 判为真就删 A（较早那遍），
     模型只回答"这两行是不是同一句录了两遍"，不负责决定删哪条。

    python ai_review.py --lines out/ai_in.json --script "F:/.../文稿.docx" \\
                        --config out/ai.json --out out/ai_out.json [--batch 40]

`out/ai.json` 形如 {"base": "https://api.deepseek.com", "model": "deepseek-chat", "key": "sk-..."}

输入行可带 `dup`（插件自己的判重结果，作为兜底）；输出对所有行给出最终的 dup。
"""

import argparse
import http.client
import io
import json
import os
import re
import socket
import sys
import time
import urllib.error
import urllib.request
import zipfile
from difflib import SequenceMatcher

CONTENT_RE = re.compile(r"[0-9A-Za-z\u3400-\u4dbf\u4e00-\u9fff]")
PARTICLES = "\u7684\u4e86\u7740\u5427\u5462\u554a\u561b\u5440\u54e6"

SYSTEM_PROMPT = """你是中文录音剪辑的校对员。给你两个材料：
1）标准文稿（作者想说的内容，可能有口语化改写）；
2）录音的逐句识别结果，每行格式为 `序号|开始秒|文本`，其中文本来自语音识别，可能有同音字错误。

请只做一件事，并严格输出 JSON：
纠错：只改**同音字/错字**，把识别文本改成标准文稿里的写法。允许口语差异；
    不许增删句子、不许合并或拆分条目、不许改动顺序、不许改动时间戳。
    严禁删减内容：不能把一句话缩短成前半截，不能补写原文没有的话，不能重写语序。
    拿不准就保持原样 —— 原样是正确的默认行为。

输出格式（必须是合法 JSON，不要 markdown 代码块、不要解释文字）：
{"items":[{"i":12,"text":"改好后的整行文本","reason":"简短理由"}],"notes":"一句话总结"}

只输出需要修改的条目。如果这一批完全没有需要改的，返回 {"items":[],"notes":"无需修改"}。"""

PAIR_SYSTEM_PROMPT = """你是中文录音剪辑的判重员。用户录口播时，一句话常会“说错/说了一半，再说一遍”。
下面给你若干「候选对」，每对是两行语音识别文本：A 是**较早**那遍，B 是**较晚**那遍。

请逐对判断：B 是不是 A 那句话说砸之后的**重录**（同一句话说了两遍，B 是重新完整说的一遍）。

判 true 的条件：两行**说的还是同一句内容**（多数情况是 B 更完整/更顺，A 少字、错字或说到一半断开）。
注意：B 有时会被时间轴切成两行，所以 B 可能只是这句话的开头一小段 —— 只要内容和 A 是同一句，**同样判 true**（下游会删掉前面那遍 A，B 那几行都留着）。

判 false 的情况（很重要，宁可判 false 也不要误标）：
- **并列/递进/枚举结构的不同部分**：例如「一方面…」「而另一方面…」、「第一」「第二」、「首先」「其次」、
  「之一」「之二」——它们是同一段话里两个不同的点，不是重录；
- 只是共用了品牌名、产品词、口号、常用短语或 2–4 个字的词（比如两行都含“神气小鹿”“到手”“一方面”），
  但整体说的不是同一句话；
- 两行讲的是不同内容，只是碰巧有相同的词。

给你看每行时会附带上下各一句（`[...]` 里的是相邻句），用上下文判断是不是并列结构。

只按上面的条件判断，不要考虑哪条“更需要剪辑”——那是下游程序的事。

输出格式（合法 JSON，不要 markdown、不要解释文字）：
{"pairs":[{"k":0,"same":true,"reason":"简短理由"}],"notes":"一句话总结"}
不需要判断的对可以省略，但**每对都要给出判断**。"""


def read_script(path):
    """Read .docx (stdlib zipfile) or plain text; returns one normalised string."""
    if not path:
        return ""
    low = path.lower()
    if low.endswith(".docx"):
        with zipfile.ZipFile(path) as z:
            xml = z.read("word/document.xml").decode("utf-8", "ignore")
        xml = re.sub(r"<w:p[ >]", "\n<w:p ", xml)
        xml = re.sub(r"<[^>]+>", "", xml)
        text = xml.replace("&amp;", "&").replace("&lt;", "<").replace("&gt;", ">")
        lines = [ln.strip() for ln in text.split("\n")]
        return "\n".join([ln for ln in lines if ln])
    with io.open(path, encoding="utf-8", errors="ignore") as f:
        return f.read()


def endpoint_of(base):
    b = (base or "").strip().rstrip("/")
    if not b:
        b = "https://api.deepseek.com"
    if b.endswith("/chat/completions"):
        return b
    return b + "/chat/completions"


def post_json(url, payload, key, timeout=180):
    data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
    req = urllib.request.Request(url, data=data, method="POST")
    req.add_header("Content-Type", "application/json")
    req.add_header("Authorization", "Bearer " + key)
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        body = resp.read().decode("utf-8", "ignore")
    return json.loads(body)


def extract_json(text):
    t = (text or "").strip()
    if t.startswith("```"):
        t = re.sub(r"^```[a-zA-Z]*\s*", "", t)
        t = re.sub(r"\s*```$", "", t)
    start = t.find("{")
    end = t.rfind("}")
    if start >= 0 and end > start:
        t = t[start:end + 1]
    return json.loads(t)


# ---------------------------------------------------------------------------
# 候选对
# ---------------------------------------------------------------------------
def safe_edit(old, new):
    """Conservative gate for model edits.

    只接受"同一句话里的错字订正"：
      * 长度几乎不变（±15%）；
      * 整体相似度 >= 0.80；
      * **允许逐字替换，但基本不允许插字/删字**（各自最多 1 个）。

    为什么要卡插删：模型会自作主张增删成分（「有细心的道友发现」→「另外 有细心的道友发现」、
    把「下集预告：这次的预告可以用惊艳来形容。」砍成「下集预告」）。同音字纠错本质是替换，
    增删几乎总是模型的过度改写 —— 这些改动会直接写进时间轴标记，错一次的代价比漏改高。
    """
    o = "".join(CONTENT_RE.findall(old or ""))
    n = "".join(CONTENT_RE.findall(new or ""))
    if not o or not n:
        return False
    if len(n) < 0.85 * len(o) or len(n) > 1.15 * len(o) + 1:
        return False
    sm = SequenceMatcher(None, o, n, autojunk=False)
    if sm.ratio() < 0.80:
        return False
    changed = ins = dele = 0
    for tag, i1, i2, j1, j2 in sm.get_opcodes():
        if tag == "equal":
            continue
        if tag == "insert":
            ins += j2 - j1
        elif tag == "delete":
            dele += i2 - i1
        changed += max(i2 - i1, j2 - j1)
    if ins > 1 or dele > 1:
        return False
    return changed <= max(2, int(0.25 * len(o)))


def _key(text):
    raw = "".join(CONTENT_RE.findall(text or ""))
    stripped = "".join(ch for ch in raw if ch not in PARTICLES)
    return stripped if len(stripped) >= 4 else raw


def _lcs_and_ratio(a, b):
    m = SequenceMatcher(None, a, b, autojunk=False)
    blk = m.find_longest_match(0, len(a), 0, len(b))
    return blk.size, m.ratio()


def is_candidate(a, b, min_len=3, frag=0.45):
    """Loose pre-filter: is this pair worth asking the model about?

    Deliberately looser than ``transcribe._is_retake`` — the model has the final
    say on semantics, this only throws away obviously unrelated lines.
    """
    if not a or not b:
        return False
    short, long_ = (a, b) if len(a) <= len(b) else (b, a)
    lcs, ratio = _lcs_and_ratio(a, b)
    if short in long_:
        # 重录的第二遍常被静音切成两行，B 可能只是开头那一小段；这种也要送给模型判断
        return True
    if ratio >= 0.45:
        return True
    if short in long_ and len(short) >= 0.4 * len(long_):
        return True
    return lcs >= min_len and lcs >= 0.5 * len(short) and lcs >= 0.3 * len(long_)


def _ctx(lines, idx):
    if idx < 0 or idx >= len(lines):
        return ""
    return lines[idx].get("text", "")


def best_partner(keys, starts, j, back=8, window=45.0):
    """给「已经被标成重复」的行找一个参照行。

    模型必须成对看才能回答「这两行是不是同一句录两遍」，所以手标（R 键）的那行
    也要凑出一对：优先用它自己记的 dup_of，否则让相似度当向导（不设门槛，
    只要在窗口内），实在都不像就退到紧邻的上一行。
    """
    if j <= 0:
        return -1
    best_i, best_r = -1, -1.0
    for i in range(max(0, j - back), j):
        if starts[j] - starts[i] > window:
            continue
        r = SequenceMatcher(None, keys[i], keys[j], autojunk=False).ratio()
        if r > best_r:
            best_i, best_r = i, r
    if best_i >= 0:
        return best_i
    if starts[j] - starts[j - 1] <= window:
        return j - 1
    return -1


def build_pairs(lines, window=45.0, back=8, min_len=3):
    keys = [_key(ln.get("text", "")) for ln in lines]
    starts = [float(ln["start"]) for ln in lines]
    pairs = []
    seen = set()
    for i in range(len(lines)):
        for j in range(i + 1, min(len(lines), i + 1 + back)):
            if starts[j] - starts[i] > window:
                break
            if is_candidate(keys[i], keys[j], min_len=min_len):
                pairs.append((i, j))
                seen.add((i, j))
    # 已经被标成「重复」的行，必须让模型看一眼 —— 这些标记常常来自 R 键手标，
    # 文字上未必相似，光靠相似度挑候选可能一对都挑不出来（实测 47 行 → 0 个候选对），
    # 那样判重结果就是空的、退回「沿用插件判重」，表现就是「AI 纠错从不纠正标错的重复句」。
    for j, ln in enumerate(lines):
        if not ln.get("dup"):
            continue
        dof = ln.get("dup_of")
        if isinstance(dof, int) and 0 <= dof < j:
            i = dof
        else:
            i = best_partner(keys, starts, j, back, window)
        if i < 0 or (i, j) in seen:
            continue
        seen.add((i, j))
        pairs.append((i, j))
    pairs.sort()
    return pairs


# ---------------------------------------------------------------------------
# 请求
# ---------------------------------------------------------------------------
def chat(url, key, model, system, user, retries, max_tokens=8000):
    payload = {
        "model": model,
        "messages": [
            {"role": "system", "content": system},
            {"role": "user", "content": user},
        ],
        "temperature": 0.0,
        "response_format": {"type": "json_object"},
        "max_tokens": max_tokens,
    }
    for attempt in range(retries):
        try:
            resp = post_json(url, payload, key)
            return extract_json(resp["choices"][0]["message"]["content"])
        except urllib.error.HTTPError as e:
            detail = ""
            try:
                detail = e.read().decode("utf-8", "ignore")[:300]
            except Exception:
                pass
            print("[!] HTTP %s %s" % (e.code, detail), file=sys.stderr)
            if e.code in (401, 403):
                raise SystemExit(3)
            time.sleep(1.5 * (attempt + 1))
        except (urllib.error.URLError, socket.timeout, http.client.HTTPException) as e:
            print("[!] 网络错误 %s" % e, file=sys.stderr)
            time.sleep(1.5 * (attempt + 1))
        except (KeyError, ValueError) as e:
            print("[!] 返回格式不符 %s" % e, file=sys.stderr)
            time.sleep(1.0)
    return None


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--lines", required=True, help="JSON: [{i,start,end,text,dup?}]")
    ap.add_argument("--script", default="", help="script .docx/.txt")
    ap.add_argument("--config", required=True, help="JSON: {base,model,key}")
    ap.add_argument("--out", required=True)
    ap.add_argument("--batch", type=int, default=40)
    ap.add_argument("--pair-batch", type=int, default=12)
    ap.add_argument("--retries", type=int, default=3)
    args = ap.parse_args()

    with io.open(args.lines, encoding="utf-8") as f:
        lines = json.load(f)
    with io.open(args.config, encoding="utf-8") as f:
        cfg = json.load(f)

    key = (cfg.get("key") or "").strip()
    if not key:
        print("[!] 没有配置 API Key", file=sys.stderr)
        return 2
    model = (cfg.get("model") or "deepseek-chat").strip()
    url = endpoint_of(cfg.get("base"))
    script = read_script(args.script) if args.script else ""
    print("文稿 %d 字，待校对 %d 行，模型 %s" % (len(script), len(lines), model), file=sys.stderr)

    # ---- 1) 文本校对 ----
    texts = {}
    notes = []
    n_batch = (len(lines) + args.batch - 1) // args.batch
    for bi, start in enumerate(range(0, len(lines), args.batch), 1):
        chunk = lines[start:start + args.batch]
        batch_lines = "\n".join("%d|%.2f|%s" % (ln["i"], ln["start"], ln["text"]) for ln in chunk)
        user = "【标准文稿】\n%s\n\n【识别结果】\n%s" % (
            script if script else "（无文稿，只根据上下文纠错）", batch_lines)
        got = chat(url, key, model, SYSTEM_PROMPT, user, args.retries)
        if got is None:
            print("[!] 第 %d/%d 批失败，跳过" % (bi, n_batch), file=sys.stderr)
            continue
        if got.get("notes"):
            notes.append(str(got["notes"]))
        n = 0
        for it in got.get("items") or []:
            try:
                idx = int(it.get("i"))
            except (TypeError, ValueError):
                continue
            txt = (it.get("text") or "").strip()
            if not txt or idx in texts:
                continue
            cur = next((ln.get("text", "") for ln in lines if int(ln["i"]) == idx), "")
            if not safe_edit(cur, txt):
                print("[!] 拒绝改动 i=%d（改幅过大）：%s -> %s" % (idx, cur[:20], txt[:20]),
                      file=sys.stderr)
                continue
            texts[idx] = txt
            n += 1
        print("校对批次 %d/%d：改动 %d 条" % (bi, n_batch, n), file=sys.stderr)

    # ---- 2) 判重（候选对 → 模型裁决 → 代码定方向）----
    pairs = build_pairs(lines)
    print("候选对 %d 个" % len(pairs), file=sys.stderr)
    verdict = {}
    if pairs:
        for bi, start in enumerate(range(0, len(pairs), args.pair_batch), 1):
            chunk = pairs[start:start + args.pair_batch]
            rows = []
            for k, (i, j) in enumerate(chunk):
                rows.append("%d.\n  A[%d] 上文[%s] | A 本行「%s」 | 下文[%s]\n  B[%d] 上文[%s] | B 本行「%s」 | 下文[%s]" % (
                    k,
                    i, _ctx(lines, i - 1), lines[i].get("text", ""), _ctx(lines, i + 1),
                    j, _ctx(lines, j - 1), lines[j].get("text", ""), _ctx(lines, j + 1)))
            user = "【候选对】\n" + "\n".join(rows)
            got = chat(url, key, model, PAIR_SYSTEM_PROMPT, user, args.retries, max_tokens=4000)
            if got is None:
                print("[!] 判重第 %d 批失败，跳过" % bi, file=sys.stderr)
                continue
            ok = 0
            for it in got.get("pairs") or []:
                try:
                    k = int(it.get("k"))
                except (TypeError, ValueError):
                    continue
                if 0 <= k < len(chunk):
                    verdict[chunk[k]] = (bool(it.get("same")), (it.get("reason") or "").strip())
                    ok += 1
            print("判重批次 %d：%d/%d 对已判" % (bi, ok, len(chunk)), file=sys.stderr)

    # 方向由代码决定：判为同一句 → 删较早那条（A），保留 B
    keeper = {}
    reasons = {}
    for (i, j), (same, why) in verdict.items():
        if same:
            keeper[i] = j
            reasons[i] = why
    # 三遍以上的情况：A→B、B→C 都判真时，A 和 B 都该删，keeper 取最后一个
    for i in list(keeper.keys()):
        j = keeper[i]
        while j in keeper:
            j = keeper[j]
        keeper[i] = j

    if not verdict:
        # 模型完全没给出判断（网络问题等）：退回插件自己的判重结果
        print("[!] 没有得到任何判重结果，沿用插件判重", file=sys.stderr)
        for ln in lines:
            if ln.get("dup"):
                keeper[int(ln["i"])] = int(ln.get("dup_of") or -1)

    items = []
    for ln in lines:
        i = int(ln["i"])
        rec = {"i": i, "dup": i in keeper}
        if i in texts:
            rec["text"] = texts[i]
        if i in reasons:
            rec["reason"] = reasons[i]
        items.append(rec)

    out = {"items": items, "notes": " / ".join(notes)}
    tmp = args.out + ".part"
    with io.open(tmp, "w", encoding="utf-8") as f:
        json.dump(out, f, ensure_ascii=False, indent=1)
    os.replace(tmp, args.out)
    print("完成：改字 %d 条，判重 %d 条 → %s" % (len(texts), len(keeper), args.out), file=sys.stderr)
    return 0


if __name__ == "__main__":
    sys.exit(main())
