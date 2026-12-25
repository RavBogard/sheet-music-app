"""Vector check: read every notehead straight out of a notation PDF and compare with a MusicXML reading.

A PDF exported by MuseScore (and other programs using SMuFL fonts) draws each
notehead, clef and accidental as a font glyph at an exact position, and staff
lines as strokes. So pitch can be computed without any model: this is the
independent check on a model's reading of the same PDF.

Usage: python3 -I vcheck.py chart.pdf reading.musicxml [--json out.json]
"""
import sys, json, re, collections, difflib
import xml.etree.ElementTree as ET
import pymupdf

HEADS = {0xE0A0: "whole", 0xE0A2: "whole", 0xE0A3: "half", 0xE0A4: "black", 0xE0A9: "x", 0xE0A8: "x", 0xE0A7: "x",
         0xE100: "slash", 0xE101: "slash", 0xE102: "slashwhole", 0xE103: "slashhalf", 0xE104: "diamond", 0xE0DB: "black", 0xE0D9: "half",
         0xE0FA: "whole", 0xE0FB: "half", 0xE0FC: "black",  # parenthesised / other shapes are close enough
         0xE0BE: "black", 0xE0BD: "half", 0xE0AF: "black", 0xE0B0: "black"}
CLEFS = {0xE050: ("G", 0), 0xE052: ("G", -7), 0xE053: ("G", 7), 0xE051: ("G", -14), 0xE054: ("G", 14),
         0xE062: ("F", 0), 0xE064: ("F", -7), 0xE065: ("F", 7), 0xE05C: ("C", 0), 0xE05D: ("C", -7),
         0xE07A: ("G", 0), 0xE07B: ("C", 0), 0xE07C: ("F", 0), 0xE069: ("P", 0), 0xE06A: ("P", 0), 0xE06D: ("T", 0), 0xE06E: ("T", 0)}
CLEF_REF = {"G": 4 * 7 + 4, "F": 3 * 7 + 3, "C": 4 * 7 + 0}  # diatonic number of the clef's own line
ACC = {0xE260: -1, 0xE261: 0, 0xE262: 1, 0xE263: 2, 0xE264: -2}
RESTS = {0xE4F4: "whole", 0xE4F5: "half", 0xE4E2: "breve", 0xE4E3: "whole", 0xE4E4: "half", 0xE4E5: "quarter", 0xE4E6: "eighth", 0xE4E7: "16th", 0xE4E8: "32nd", 0xE4E9: "64th"}
DOT = 0xE1E7
CSYM = {0xED60: -1, 0xED62: 1}  # the flat and sharp made for chord symbols
LETTERS = "CDEFGAB"


# Sibelius draws with its own fonts (Opus, Reprise, Inkpen, Helsinki), which share one older layout.
SIB = {0x153: 0xE0A4, 0x2D9: 0xE0A3, 0x77: 0xE0A2, 0x26: 0xE050, 0x56: 0xE052, 0x3F: 0xE062, 0x42: 0xE05C,
       0x62: 0xE260, 0x6E: 0xE261, 0x23: 0xE262, 0x6A: 0xE240, 0x4A: 0xE241, 0x72: 0xE242, 0x52: 0xE243,
       0xBF: 0xE0A9, 0x152: 0xE4E5, 0x2030: 0xE4E6, 0x2248: 0xE4E7, 0xD3: 0xE4E4, 0x2211: 0xE4E3, 0x6B: 0xE1E7}
SIB_SPECIAL = {0x2122: (0xE1E7, 1.0), 0x65: (0xE0A4, 0.7), 0x45: (0xE0A3, 0.7), 0x25: (0xE0A2, 0.7),
               0x56: (0xE101, 1.0), 0x2B: (0xE104, 1.0)}  # a rhythm slash; an open diamond (a half or whole slash)
SIB_CHORD = str.maketrans({"‹": "m", "¨": "b", "©": "#", "º": "dim", "µ": "maj", "Ø": "m7b5"})  # the dot; cue-size heads
SIB.update({0xCF: 0xE0A4, 0xFA: 0xE0A3, 0xCE: 0xE4E5, 0xE4: 0xE4E6, 0xC5: 0xE4E7, 0xEE: 0xE4E4, 0xB7: 0xE4E3})  # the same signs as raw bytes
# Finale's older fonts (Maestro, Petrucci, Jazz, Broadway Copyist) use the same layout
SIB_FONT = re.compile(r"^(?:[A-Z]{6}\+)?(Opus|Reprise|Inkpen2?|Helsinki|Maestro|Petrucci|Jazz|BroadwayCopyist)(Special)?(Std)?$")


def read_pdf(path):
    doc = pymupdf.open(path)
    staves, glyphs, texts, fonts = [], [], [], collections.Counter()
    stems, beams, text_acc, eights = [], [], [], []
    for pno, page in enumerate(doc):
        segs = collections.defaultdict(list)
        verts = []
        tri_seen = set()
        for d in page.get_drawings():
            if d["type"] in ("f", "fs") and [it[0] for it in d["items"]] in (["l"] * 4, ["re"]):
                r = d["rect"]
                beams.append({"page": pno, "x0": r.x0, "x1": r.x1, "y0": r.y0, "y1": r.y1})
            if d["type"] in ("f", "fs") and [it[0] for it in d["items"]] == ["l"] * 3:
                # a PDF printed from a phone draws each beam as two triangles with one outline
                r = d["rect"]
                key = (round(r.x0, 1), round(r.y0, 1), round(r.x1, 1), round(r.y1, 1))
                if key not in tri_seen:
                    tri_seen.add(key)
                    beams.append({"page": pno, "x0": r.x0, "x1": r.x1, "y0": r.y0, "y1": r.y1})
            for it in d["items"]:
                if it[0] != "l":
                    continue
                a, b = it[1], it[2]
                if abs(a.x - b.x) < 0.2 and abs(a.y - b.y) > 6:
                    verts.append(((a.x + b.x) / 2, min(a.y, b.y), max(a.y, b.y)))
                    stems.append({"page": pno, "x": (a.x + b.x) / 2, "y0": min(a.y, b.y), "y1": max(a.y, b.y)})
                if abs(a.y - b.y) < 0.2 and abs(a.x - b.x) > 12:
                    segs[round((a.y + b.y) / 2, 1)].append((min(a.x, b.x), max(a.x, b.x)))
        def group(min_len, want_sp=None):
            ys = sorted(y for y, sg in segs.items() if sum(q - p for p, q in sg) > min_len and y not in used)
            merged = []
            for y in ys:
                if merged and y - merged[-1] < 0.25:
                    segs[merged[-1]] += segs[y]
                else:
                    merged.append(y)
            i = 0
            while i + 4 < len(merged):
                five = merged[i:i + 5]
                gaps = [five[k + 1] - five[k] for k in range(4)]
                sp = sum(gaps) / 4
                ext = [(min(p for p, _ in segs[y]), max(q for _, q in segs[y])) for y in five]
                same = max(e[0] for e in ext) - min(e[0] for e in ext) < 1.0 and max(e[1] for e in ext) - min(e[1] for e in ext) < 1.0
                ok = 2.5 < sp < 14 and max(gaps) - min(gaps) < 0.35
                if want_sp is not None:
                    ok = ok and same and abs(sp - want_sp) < 0.2
                step = 5
                if not ok and want_sp is None:
                    # another long line (an ending bracket, a hairpin) can lie between the staff lines
                    for j in range(i + 1, min(i + 4, len(merged))):
                        sp2 = merged[j] - merged[i]
                        pick = [next((y for y in merged[i:i + 10] if abs(y - (merged[i] + k * sp2)) < 0.3), None) for k in range(5)]
                        if 2.5 < sp2 < 14 and None not in pick:
                            e2 = [(min(p for p, _ in segs[y]), max(q for _, q in segs[y])) for y in pick]
                            if max(e[0] for e in e2) - min(e[0] for e in e2) < 1.0 and max(e[1] for e in e2) - min(e[1] for e in e2) < 1.0:
                                five, ext, sp, ok, step = pick, e2, sp2, True, merged.index(pick[4]) - i + 1
                                break
                if ok:
                    x0, x1 = min(e[0] for e in ext), max(e[1] for e in ext)
                    # a bar line is a vertical stroke that covers the staff from its top line to its bottom line
                    bars = sorted({round(x, 1) for x, y0, y1 in verts if y0 <= five[0] + 0.4 and y1 >= five[4] - 0.4 and x0 - 1 <= x <= x1 + 1
                                   and ((abs(y0 - five[0]) < 0.7 and abs(y1 - five[4]) < 0.7) or y1 - y0 > 8 * sp)})
                    staves.append({"page": pno, "ys": five, "sp": sp, "x0": x0, "x1": x1, "bounds": [x0] + [q for q in bars if q > x0 + 2]})
                    used.update(five)
                    i += step
                else:
                    i += 1
        used = set()
        n0 = len(staves)
        group(150)
        if staves:
            # a short last system (one or two bars) has the same line spacing as the others, even alone on its page
            pool = staves[n0:] or staves
            sp = sorted(st["sp"] for st in pool)[len(pool) // 2]
            # staves the first pass missed: a short last system, or one with other long lines lying between its lines
            rest = sorted(y for y, sg in segs.items() if sum(q - p for p, q in sg) > 25 and y not in used)
            ext = lambda y: (min(p for p, _ in segs[y]), max(q for _, q in segs[y]))
            for y in rest:
                if y in used:
                    continue
                five = [y]
                for k in range(1, 5):
                    c = [z for z in rest if z not in used and abs(z - (y + k * sp)) < 0.3 and abs(ext(z)[0] - ext(y)[0]) < 1 and abs(ext(z)[1] - ext(y)[1]) < 1]
                    if not c:
                        break
                    five.append(min(c, key=lambda z: abs(z - (y + k * sp))))
                if len(five) == 5 and not any(abs(y - u) < 0.25 for u in used):
                    x0, x1 = ext(y)
                    bars = sorted({round(x, 1) for x, y0, y1 in verts if y0 <= five[0] + 0.4 and y1 >= five[4] - 0.4 and x0 - 1 <= x <= x1 + 1
                                   and ((abs(y0 - five[0]) < 0.7 and abs(y1 - five[4]) < 0.7) or y1 - y0 > 8 * sp)})
                    staves.append({"page": pno, "ys": five, "sp": sp, "x0": x0, "x1": x1, "bounds": [x0] + [q for q in bars if q > x0 + 2]})
                    used.update(five)
        staves[n0:] = sorted(staves[n0:], key=lambda st: st["ys"][0])
        # staves joined by one vertical stroke (the line at the left of a system) belong to one system
        for a, b in zip(staves[n0:], staves[n0 + 1:]):
            b["joined"] = any(y0 <= a["ys"][4] + 0.5 and y1 >= b["ys"][0] - 0.5 and abs(x - a["x0"]) < 1.5 and abs(x - b["x0"]) < 1.5 for x, y0, y1 in verts)
        for blk in page.get_text("rawdict")["blocks"]:
            for line in blk.get("lines", []):
                for sp_ in line["spans"]:
                    sib = SIB_FONT.match(sp_["font"])
                    if sib:
                        fonts[sp_["font"]] += len(sp_["chars"])
                        for c in sp_["chars"]:
                            if sib.group(2) and ord(c["c"]) == 0x2039:
                                eights.append((pno, c["origin"][0], c["origin"][1]))
                            hit = SIB_SPECIAL.get(ord(c["c"])) if sib.group(2) else (SIB.get(ord(c["c"])), 1.0)
                            if not sib.group(2) and sib.group(1) in ("Maestro", "Petrucci", "Jazz", "BroadwayCopyist"):
                                # in Finale's fonts the full stop is the note dot, and Jazz draws a rhythm slash as a quote mark
                                hit = {0x2E: (DOT, 1.0), 0x2019: (0xE101, 1.0)}.get(ord(c["c"]), hit)
                            if hit and hit[0]:
                                glyphs.append({"page": pno, "cp": hit[0], "x": c["origin"][0], "y": c["origin"][1], "size": sp_["size"] * hit[1]})
                        continue
                    music = any(0xE000 <= ord(c["c"]) <= 0xF8FF for c in sp_["chars"])
                    if music and sp_["chars"] and sp_["chars"][0]["c"] in "ABCDEFG":
                        # a chord symbol whose tail ("sus", "maj7") is a single special glyph
                        music = False
                        sp_["chars"] = [c for c in sp_["chars"] if not 0xE000 <= ord(c["c"]) <= 0xF8FF]
                    if music:
                        fonts[sp_["font"]] += len(sp_["chars"])
                        for c in sp_["chars"]:
                            (text_acc if (sp_["font"].endswith("Text") and ord(c["c"]) in ACC) or ord(c["c"]) in CSYM else glyphs).append(
                                {"page": pno, "cp": ord(c["c"]), "x": c["origin"][0], "y": c["origin"][1], "size": sp_["size"]})
                    else:
                        sibc = "Chords" in sp_["font"]
                        def clean(t):
                            t = t.strip()
                            if sibc:
                                t = t.translate(SIB_CHORD)  # Sibelius's chord font has its own signs for minor, flat and sharp
                                mm = re.match(r"^([A-G][b#]?)(.*?)(/[A-G][b#]?)?$", t)
                                if mm:  # only the root and bass are compared; the font's other signs are dropped
                                    t = mm.group(1) + ("m" if mm.group(2).startswith("m") and not mm.group(2).startswith("maj") else "") + (mm.group(3) or "")
                            if len(t) > 2 and t[0] == "(" and t[-1] == ")" and CHORD_RE.match(t[1:-1].translate(NORM)):
                                t = t[1:-1]  # a chord printed in brackets
                            return t
                        # several chord symbols can arrive as one run of text, with or without a space between them
                        runs, cur = [], []
                        for c in sp_["chars"]:
                            if c["c"].isspace():
                                if cur:
                                    runs.append(cur)
                                cur = []
                                continue
                            if cur and c["c"] in "ABCDEFG" and cur[-1]["c"] not in "/(" :
                                runs.append(cur)
                                cur = []
                            cur.append(c)
                        if cur:
                            runs.append(cur)
                        pieces = [(clean("".join(c["c"] for c in r)), r[0]["origin"][0]) for r in runs]
                        if len(pieces) > 1 and all(CHORD_RE.match(p.translate(NORM)) for p, _ in pieces):
                            for p, x in pieces:
                                texts.append({"page": pno, "font": sp_["font"], "size": sp_["size"], "text": p, "x": x, "y": sp_["origin"][1]})
                            continue
                        t = clean("".join(c["c"] for c in sp_["chars"]))
                        if t:
                            texts.append({"page": pno, "font": sp_["font"], "size": sp_["size"], "text": t, "x": sp_["bbox"][0], "y": sp_["origin"][1]})
    for pno, ex, ey in eights:
        # a small 8 printed under a G clef: the staff sounds an octave lower
        for g in glyphs:
            if g["page"] == pno and g["cp"] == 0xE050 and abs(g["x"] - ex) < 10 and 6 < ey - g["y"] < 30:
                g["cp"] = 0xE052
    read_pdf.stems, read_pdf.beams, read_pdf.text_acc = stems, beams, text_acc
    return staves, glyphs, texts, fonts


FLAGS = {0xE240: 1, 0xE241: 1, 0xE242: 2, 0xE243: 2, 0xE244: 3, 0xE245: 3, 0xE246: 4, 0xE247: 4}
LEVELS = ["quarter", "eighth", "16th", "32nd", "64th"]


def beam_level(g, sp, glyphs):
    """How many beams or flag strokes a black notehead carries: 0 quarter, 1 eighth, 2 sixteenth..."""
    w = 1.18 * sp
    own = [st for st in read_pdf.stems if st["page"] == g["page"]
           # a stem going up leaves the right side of the head, a stem going down the left side
           and ((abs(st["x"] - g["x"]) < 0.3 * sp and st["y1"] > g["y"] + 1.5 * sp)
                or (abs(st["x"] - (g["x"] + w)) < 0.35 * sp and st["y0"] < g["y"] - 1.5 * sp))
           and st["y0"] - 0.6 * sp <= g["y"] <= st["y1"] + 0.6 * sp and st["y1"] - st["y0"] < 12 * sp]
    if not own:
        # a second in a chord: one head sits on the other side of the shared stem
        own = [st for st in read_pdf.stems if st["page"] == g["page"]
               and ((abs(st["x"] - g["x"]) < 0.3 * sp and st["y0"] < g["y"] - 1.5 * sp)
                    or (abs(st["x"] - (g["x"] + w)) < 0.35 * sp and st["y1"] > g["y"] + 1.5 * sp))
               and st["y0"] - 0.6 * sp <= g["y"] <= st["y1"] + 0.6 * sp and st["y1"] - st["y0"] < 12 * sp]
    if not own:
        return 0
    st = max(own, key=lambda t: t["y1"] - t["y0"])
    n = sum(1 for b in read_pdf.beams if b["page"] == g["page"] and b["x1"] - b["x0"] > 0.6 * sp and 0.2 * sp < b["y1"] - b["y0"] < 4 * sp
            and b["x0"] - 0.25 * sp <= st["x"] <= b["x1"] + 0.25 * sp and b["y1"] >= st["y0"] - 0.6 * sp and b["y0"] <= st["y1"] + 0.6 * sp)
    if n:
        return n
    fl = [FLAGS[q["cp"]] for q in glyphs if q["cp"] in FLAGS and q["page"] == g["page"] and abs(q["x"] - st["x"]) < 0.5 * sp
          and st["y0"] - 1.5 * sp <= q["y"] <= st["y1"] + 1.5 * sp]
    return max(fl) if fl else 0


def pdf_notes(staves, glyphs):
    """Per staff: list of notes {x, diat, alter, kind, small, measure}; plus counts of rests and dots."""
    for g in glyphs:
        cands = [s for s in staves if s["page"] == g["page"] and s["x0"] - 40 <= g["x"] <= s["x1"] + 5]
        g["staff"] = min(cands, key=lambda s: abs((s["ys"][0] + s["ys"][4]) / 2 - g["y"])) if cands else None
    out = []
    for si, s in enumerate(staves):
        mine = sorted((g for g in glyphs if g["staff"] is s), key=lambda g: g["x"])
        if not mine:
            out.append({"notes": [], "rests": [], "dots": 0, "clef": None, "skip": "empty"})
            continue
        half = s["sp"] / 2
        pos = lambda y: round((s["ys"][4] - y) / half)
        main = collections.Counter(round(g["size"], 1) for g in mine if g["cp"] in HEADS).most_common(1)
        main = main[0][0] if main else None
        heads = [g for g in mine if g["cp"] in HEADS]
        clef, key, carry, notes, rests, dots, last_key_x, cur_measure = None, {}, {}, [], [], 0, None, -1
        skip = None
        first_note_x = heads[0]["x"] if heads else 1e9
        for g in mine:
            cp = g["cp"]
            m = sum(1 for b in s["bounds"][1:] if g["x"] > b - 0.5)
            if m != cur_measure:
                cur_measure, carry = m, {}
            if cp in CLEFS:
                kind, shift = CLEFS[cp]
                if kind in "PT":
                    skip = "percussion or tab staff"
                else:
                    clef = (CLEF_REF[kind] + shift, pos(g["y"]))
            elif cp in ACC:
                p = pos(g["y"])
                owner = [h for h in heads if 0 < h["x"] - g["x"] < 3.2 * s["sp"] and pos(h["y"]) == p]
                if owner and g["x"] < first_note_x and min(h["x"] for h in owner) - g["x"] > 2.3 * s["sp"] \
                        and not any(o["cp"] in ACC and g["x"] < o["x"] < first_note_x for o in mine):
                    owner = []  # before the first note and well clear of it: the key signature, not that note's accidental
                if owner and g["x"] > first_note_x - 3.2 * s["sp"] - 1:
                    g["_for"] = min(owner, key=lambda h: h["x"])
                    g["_for"].setdefault("_acc", ACC[cp])
                elif clef:
                    if last_key_x is None or g["x"] - last_key_x > 2.5 * s["sp"]:
                        key = {}
                    last_key_x = g["x"]
                    letter = (clef[0] + p - clef[1]) % 7
                    if ACC[cp] == 0:
                        key.pop(letter, None)
                    else:
                        key[letter] = ACC[cp]
            elif cp in HEADS:
                kind = HEADS[cp]
                if clef is None:
                    skip = skip or "note before any clef"
                    continue
                diat = clef[0] + pos(g["y"]) - clef[1]
                if "_acc" in g:
                    carry[diat] = g["_acc"]
                alter = carry.get(diat, key.get(diat % 7, 0))
                small = main is not None and g["size"] < main * 0.85
                if kind == "black":
                    kind = LEVELS[min(beam_level(g, s["sp"], glyphs), 4)]
                if kind == "diamond":
                    stem = any(t["page"] == g["page"] and -0.4 * s["sp"] < t["x"] - g["x"] < 1.7 * s["sp"]
                               and t["y0"] - s["sp"] < g["y"] < t["y1"] + s["sp"] and t["y1"] - t["y0"] > 2 * s["sp"]
                               and not any(abs(t["x"] - b) < 0.6 for b in s["bounds"]) for t in read_pdf.stems)
                    kind = "slashhalf" if stem else "slashwhole"
                notes.append({"x": g["x"], "diat": diat, "alter": alter, "kind": kind, "small": small,
                              "measure": m, "explicit": "_acc" in g})
            elif cp in RESTS:
                rests.append(RESTS[cp])
            elif cp == DOT:
                if not any(o is not g and o["cp"] == DOT and abs(o["x"] - g["x"]) < 0.6 and 0.6 * s["sp"] < abs(o["y"] - g["y"]) < 1.4 * s["sp"] for o in mine) \
                        or not (any(abs(b - g["x"]) < 2.2 * s["sp"] for b in s["bounds"]) and abs(g["y"] - s["ys"][2]) < 0.8 * s["sp"]):
                    dots += 1
        # chords: heads sharing a stem sit within about one notehead of each other
        notes.sort(key=lambda n: n["x"])
        cluster, seq, last_x, prev_small = 0, [], None, False
        for n in notes:
            gap = (0.9 if n["small"] or prev_small else 1.35) * s["sp"]
            prev_small = n["small"]  # small notes sit closer together
            if last_x is not None and n["x"] - last_x > gap:
                cluster += 1
            last_x = n["x"] if last_x is None or n["x"] - last_x > gap else last_x
            n["cluster"] = cluster
        notes.sort(key=lambda n: (n["cluster"], n["diat"], n["kind"]))
        out.append({"notes": notes, "rests": rests, "dots": dots, "clef": clef, "skip": skip, "key": dict(key)})
    return out


def xml_parts(path):
    root = ET.parse(path).getroot()
    parts = []
    for part in root.findall("part"):
        nstaves = 1
        streams = collections.defaultdict(list)
        rests, dots = collections.Counter(), 0
        div = 1
        shift = {}
        for mi, m in enumerate(part.findall("measure")):
            t = 0
            prev = 0
            gk = 0
            for el in m:
                if el.tag == "direction":
                    for o in el.iter("octave-shift"):
                        st_ = int(el.findtext("staff") or 1)
                        step_ = 7 * (int(o.get("size") or 8) // 7)
                        shift[st_] = {"down": step_, "up": -step_}.get(o.get("type"), 0)
                if el.tag == "attributes":
                    if el.findtext("divisions"):
                        div = int(el.findtext("divisions"))
                    if el.findtext("staves"):
                        nstaves = int(el.findtext("staves"))
                elif el.tag == "backup":
                    t -= int(el.findtext("duration")) / div
                elif el.tag == "forward":
                    t += int(el.findtext("duration")) / div
                elif el.tag == "note":
                    grace = el.find("grace") is not None
                    gk = (gk + 1 if grace else 0)  # several grace notes in a row keep their printed order
                    chord = el.find("chord") is not None
                    dur = 0 if grace else int(el.findtext("duration") or 0) / div
                    onset = prev if chord else t
                    staff = int(el.findtext("staff") or 1)
                    typ = el.findtext("type")
                    dots += len(el.findall("dot"))
                    if el.find("rest") is not None:
                        if el.get("print-object") != "no":
                            rests["whole" if el.find("rest").get("measure") == "yes" or typ is None else typ] += 1
                    else:
                        p = el.find("pitch")
                        head = el.findtext("notehead") or ""
                        if p is None:
                            kind, diat, alter = "unpitched", 0, 0
                        else:
                            diat = int(p.findtext("octave")) * 7 + LETTERS.index(p.findtext("step"))
                            alter = int(float(p.findtext("alter") or 0))
                            kind = "grace" if grace else "whole" if typ in ("whole", "breve") else typ or "quarter"
                        if p is not None and shift.get(staff):
                            diat -= shift[staff]  # under an 8va line the page shows the note an octave away from its sound
                        if "slash" in head or head == "diamond":
                            kind = "slashwhole" if typ == "whole" else "slashhalf" if typ == "half" else "slash"
                        elif head in ("x", "cross"):
                            kind = "x"
                        tied = any(x.get("type") == "stop" for x in el.findall("tie"))
                        streams[staff].append({"m": mi + 1, "onset": onset - (0.002 - 0.0001 * gk if grace else 0), "diat": diat, "alter": alter,
                                               "kind": kind, "tied": tied, "grace": grace})
                    if not chord and not grace:
                        prev = t
                        t += dur
        for st in range(1, nstaves + 1):
            seq = sorted(streams[st], key=lambda n: (n["m"], round(n["onset"], 4), n["diat"], n["kind"]))
            parts.append({"part": part.get("id"), "staff": st, "notes": seq})
        parts[-1]["rests"], parts[-1]["dots"] = rests, dots
    return parts


CHORD_RE = re.compile(r"^[A-G][#b\u266f\u266d]?(maj|Maj|MAJ|min|Min|dim|aug|sus|add|omit|no|alt|[mM+\u00b0\u00f8\u0394\u25b3^-]|[0-9]|[#b\u266f\u266d]|[(),]|/[A-G][#b\u266f\u266d]?|/(?=[0-9]))*$")
NORM = str.maketrans({"\u2019": "'", "\u2018": "'", "\u201c": '"', "\u201d": '"', "\u266f": "#", "\u266d": "b", "\u00a0": " ",
                      "\ufb01": "fi", "\ufb02": "fl", "\ufb00": "ff", "\ufb03": "ffi", "\ufb04": "ffl"})


def words(t):
    out = []
    for w in re.split(r"[\s\u2010-\u2015_-]+", t.translate(NORM)):
        w = w.strip("-_.,;:!?\"()[]")
        if w:
            out.append(w)
    return out


def text_check(staves, texts, xml_path):
    """Lyrics and chord symbols: what the reading holds against the words printed in the PDF."""
    root = ET.parse(xml_path).getroot()
    lyr, lyr_order = collections.Counter(), []
    for t in root.iter("lyric"):
        for w in words(t.findtext("text") or ""):
            lyr[w] += 1
            lyr_order.append(w)
    roots_xml = []
    for h in root.iter("harmony"):
        r = h.find("root")
        if r is not None and (h.findtext("kind") or "") != "none" and r.find("root-step").get("text") != "":  # "N.C." has no root; "/G" alone prints no root
            a = int(float(r.findtext("root-alter") or 0))
            roots_xml.append(r.findtext("root-step") + {1: "#", -1: "b", 0: ""}.get(a, "?"))
    # which type style the lyrics are printed in
    style = collections.Counter()
    for t in texts:
        ws = words(t["text"])
        if ws and all(w in lyr for w in ws) and not CHORD_RE.match(t["text"].translate(NORM).replace(" ", "")):
            style[(t["font"], round(t.get("size", 0) * 2) / 2)] += len(ws)
    lyric_fonts = {k for k, v in style.items() if v >= max(3, 0.15 * sum(style.values()))} if style else set()
    printed, chords = collections.Counter(), []
    sysno, n_ = [], -1
    for st in staves:
        n_ += 0 if st.get("joined") and sysno else 1
        sysno.append(n_)
    # position is used only when no chord can be told from the lyrics by its type style
    by_style = sum(1 for t in texts if CHORD_RE.match(t["text"].translate(NORM).strip().replace(" ", ""))
                   and (t["font"], round(t.get("size", 0) * 2) / 2) not in lyric_fonts)
    use_pos = bool(roots_xml) and by_style < max(1, len(roots_xml) // 4)
    for t in texts:
        tok = t["text"].translate(NORM).strip()
        if (t["font"], round(t.get("size", 0) * 2) / 2) not in lyric_fonts and tok in ("m", "maj", "sus", "dim", "aug", "add", "7", "9", "6", "11", "13", "5", "2", "4"):
            continue  # the tail of a chord symbol printed as its own piece
        above = False
        if use_pos and staves and CHORD_RE.match(tok.replace(" ", "")):
            # where chords and lyrics share one type style, a chord is the one printed just above a staff
            below = [st["ys"][0] - t["y"] for st in staves if st["page"] == t["page"] and st["ys"][0] > t["y"]]
            over = [t["y"] - st["ys"][4] for st in staves if st["page"] == t["page"] and st["ys"][4] < t["y"]]
            above = bool(below) and min(below) < 8 * staves[0]["sp"] and (not over or min(below) < min(over))
        if CHORD_RE.match(tok.replace(" ", "")) and ((t["font"], round(t.get("size", 0) * 2) / 2) not in lyric_fonts or above) and staves:
            cand = [i for i, s in enumerate(staves) if s["page"] == t["page"]]
            if cand:
                i = min(cand, key=lambda i: abs(staves[i]["ys"][0] - t["y"]) + (0 if staves[i]["ys"][0] > t["y"] else 3 * staves[i]["sp"]))
                if any(st["page"] == t["page"] and t["x"] < st["x0"] - 2 and st["ys"][0] - st["sp"] < t["y"] < st["ys"][4] + 2 * st["sp"] for st in staves):
                    for w in words(tok):
                        printed[w] += 1
                    continue  # a letter beside the staff names the voice (S, A, T, B, C for cantor): not a chord
                m = re.match(r"^[A-G][#b]?", tok)
                rt = m.group(0)
                if len(rt) == 1 and len(tok) == 1:
                    # a sharp or flat set as its own glyph right after the letter
                    for g in read_pdf.text_acc:
                        if g["page"] == t["page"] and abs(g["y"] - t["y"]) < 8 and 0 < g["x"] - t["x"] < 14 and {**ACC, **CSYM}[g["cp"]] in (1, -1):
                            rt += "#" if {**ACC, **CSYM}[g["cp"]] == 1 else "b"
                            break
                chords.append((t["page"], sysno[i], t["x"], rt, tok, (t["font"], round(t.get("size", 0) * 2) / 2)))
                continue
        for w in words(tok):
            printed[w] += 1
    chords.sort()
    # a boxed rehearsal letter (A, B, C...) looks like a chord symbol: drop one for each rehearsal mark in the reading
    main_style = collections.Counter(c[5] for c in chords).most_common(1)
    for r in root.iter("rehearsal"):
        txt = (r.text or "").strip()
        hit = [c for c in chords if c[4] == txt and main_style and c[5] != main_style[0][0]] or sorted((c for c in chords if c[4] == txt), key=lambda c: c[2])[:1]
        if hit and len(chords) > len(roots_xml):
            chords.remove(hit[0])
    # a part label such as "C" or "Bb" at the top of the page is not a chord
    for el in list(root.iter("part-name")) + list(root.iter("credit-words")):
        txt = (el.text or "").strip()
        hit = [c for c in chords if c[4] in (txt, txt.strip("()"))]
        if hit and len(chords) > len(roots_xml):
            chords.remove(hit[0])
    roots_pdf = [c[3] for c in chords]
    missing = lyr - printed
    # syllables printed as one word with no hyphen: "na na na" against "nanana"
    left = collections.Counter({w.lower(): c for w, c in (printed - lyr).items()})
    def split_into(word, pool):
        """Cut `word` into pieces that are all in `pool` (a counter of lowercase syllables), or None."""
        if not word:
            return []
        for n in range(len(word), 0, -1):
            piece = word[:n]
            if pool[piece] > 0:
                pool[piece] -= 1
                rest = split_into(word[n:], pool)
                if rest is not None:
                    return [piece] + rest
                pool[piece] += 1
        return None
    full = collections.Counter(w.lower() for w in lyr.elements())
    for joined in sorted(left.elements(), key=len, reverse=True):
        miss_low = collections.Counter()
        for w, c in missing.items():
            if c > 0:
                miss_low[w.lower()] += c
        # first from the words still unaccounted for; failing that, from any lyric word
        pieces = split_into(joined, collections.Counter(miss_low))
        if not pieces or len(pieces) < 2:
            pieces = split_into(joined, collections.Counter(full))
        if not pieces or len(pieces) < 2:
            # "nu,vet": two words printed touching, with punctuation between them
            bare = re.sub(r"[^\w']", "", joined)
            strip = lambda c: collections.Counter({re.sub(r"[^\w']", "", w): n for w, n in c.items()})
            got = split_into(bare, strip(miss_low)) if bare != joined else None
            if got and len(got) > 1:
                pieces = [next(w for w in miss_low if re.sub(r"[^\w']", "", w) == g) for g in got]
        if pieces and len(pieces) > 1:
            for p in pieces:
                for w in list(missing):
                    if missing[w] > 0 and w.lower() == p:
                        missing[w] -= 1
                        break
    missing = +missing
    out = {"lyric_words_reading": sum(lyr.values()), "lyrics_not_printed": sorted(missing.elements())[:30],
           "printed_not_in_reading": sorted((printed - lyr).elements())[:80],
           "chords_pdf": len(roots_pdf), "chords_reading": len(roots_xml), "chord_diffs": []}
    if roots_pdf != roots_xml and re.search(r"[Cc]apo", open(xml_path, encoding="utf-8").read()):
        # a capo chart prints two chord rows; they are compared as a set, since the rows interleave
        cp_, cx_ = collections.Counter(roots_pdf), collections.Counter(roots_xml)
        if not (cp_ - cx_) and sum((cx_ - cp_).values()) <= 1:
            out["capo_rows"] = True
            return out
        # or the reading holds one row as chords and the capo row as plain words: the rows differ in type style
        for sty_ in {c[5] for c in chords}:
            if [c[3] for c in chords if c[5] == sty_] == roots_xml:
                out["capo_rows"] = True
                out["chords_pdf"] = len(roots_xml)
                return out
    sm = difflib.SequenceMatcher(None, roots_pdf, roots_xml, autojunk=False)
    for op, i1, i2, j1, j2 in sm.get_opcodes():
        if op != "equal":
            out["chord_diffs"].append({"pdf": roots_pdf[i1:i2], "reading": roots_xml[j1:j2], "after": roots_pdf[max(0, i1 - 3):i1]})
    return out


def name(n):
    return f"{LETTERS[n['diat'] % 7]}{ {-2:'bb',-1:'b',0:'',1:'#',2:'##'}[n['alter']] }{n['diat'] // 7}"


def tok(n, pitched=True):
    if n["kind"].startswith("slash") or n["kind"] == "unpitched":
        return n["kind"]
    return f"{name(n)}:{n['kind']}"


def compare(pdf_path, xml_path):
    staves, glyphs, texts, fonts = read_pdf(pdf_path)
    report = {"fonts": dict(fonts), "staves": len(staves), "problems": [], "diffs": [], "ok": False}
    if not staves or not fonts:
        report["problems"].append("No vector notation in this PDF (a scan or picture): the vector check does not apply.")
        return report
    per_staff = pdf_notes(staves, glyphs)
    parts = xml_parts(xml_path)
    S = len(parts)
    live = [(s, d) for s, d in zip(staves, per_staff)]
    systems = []
    for i, st in enumerate(staves):
        if st.get("joined") and systems:
            systems[-1].append(i)
        else:
            systems.append([i])
    assign = None  # for each part, the staves that print it, when some systems hide empty staves
    if S > 1 and len(systems) > 1 and all(len(g) <= S for g in systems) and any(len(g) < S for g in systems) and any(len(g) > 1 for g in systems):
        import itertools
        assign, ptr = [[] for _ in range(S)], [0] * S
        for g in systems:
            best = None
            for combo in itertools.combinations(range(S), len(g)):
                score = 0
                for i, k in zip(g, combo):
                    a = [tok(n) for n in per_staff[i]["notes"]]
                    b = [tok(n) for n in parts[k]["notes"][ptr[k]:ptr[k] + len(a)]]
                    score += sum(x == y for x, y in zip(a, b)) - (len(a) - len(b))
                if best is None or score > best[0]:
                    best = (score, combo)
            for i, k in zip(g, best[1]):
                assign[k].append(i)
                ptr[k] += len(per_staff[i]["notes"])
        report["hidden_staves"] = sum(S - len(g) for g in systems)
    if assign is None and len(live) % S != 0:
        report["problems"].append(f"The PDF has {len(live)} staves, which is not a multiple of the reading's {S} staff/staves per system. Hidden empty staves or a layout this check does not follow.")
        return report
    pdf_total = sum(len(d["notes"]) for _, d in live)
    xml_total = sum(len(p["notes"]) for p in parts)
    report.update({"pdf_notes": pdf_total, "xml_notes": xml_total, "systems": len(systems) if assign else len(live) // S})
    for k, part in enumerate(parts):
        pdf_seq, where = [], []
        for idx in (assign[k] if assign else range(k, len(live), S)):
            s, d = live[idx]
            if d["skip"] and d["skip"] != "empty":
                report["problems"].append(f"Staff {idx + 1}: {d['skip']}; not checked.")
            for n in d["notes"]:
                pdf_seq.append(n)
                where.append((s["page"] + 1, idx // S + 1, round(n["x"]), n["measure"]))
        a = [tok(n) for n in pdf_seq]
        b = [tok(n) for n in part["notes"]]
        sm = difflib.SequenceMatcher(None, a, b, autojunk=False)
        ops = []
        for o in sm.get_opcodes():
            # two differences with at most two matching notes between them are looked at as one place
            if ops and o[0] != "equal" and len(ops) >= 2 and ops[-1][0] == "equal" and ops[-1][2] - ops[-1][1] <= 2 and ops[-2][0] != "equal":
                eq = ops.pop(); prev = ops.pop()
                ops.append(("replace", prev[1], o[2], prev[3], o[4]))
            else:
                ops.append(o)
        for op, i1, i2, j1, j2 in ops:
            if op == "equal":
                continue
            # the same notes in another order: two voices starting together
            if sorted(a[i1:i2]) == sorted(b[j1:j2]):
                continue
            # a tied note keeps the accidental of the note it is tied from, with no accidental drawn;
            # a grace note is drawn as a small note, whatever its written value
            def same(q):
                x, y = pdf_seq[i1 + q], part["notes"][j1 + q]
                return a[i1 + q] == b[j1 + q] or (y["tied"] and x["diat"] == y["diat"] and x["kind"] == y["kind"]) \
                    or (y["grace"] and x["small"] and x["diat"] == y["diat"] and x["alter"] == y["alter"])
            if op == "replace" and i2 - i1 == j2 - j1 and all(same(q) for q in range(i2 - i1)):
                continue
            report["diffs"].append({
                "part": part["part"], "staff": part["staff"],
                "pdf": a[i1:i2], "reading": b[j1:j2],
                "reading_measure": part["notes"][min(j1, len(part["notes"]) - 1)]["m"] if part["notes"] else None,
                "pdf_at": {"page": where[min(i1, len(where) - 1)][0], "system": where[min(i1, len(where) - 1)][1], "x": where[min(i1, len(where) - 1)][2]} if where else None,
            })
    pdf_rests = collections.Counter(r for _, d in live for r in d["rests"])
    xml_rests = collections.Counter()
    for p in parts:
        xml_rests.update(p.get("rests", {}))
    pdf_dots = sum(d["dots"] for _, d in live)
    xml_dots = sum(p.get("dots", 0) for p in parts)
    report["rests"] = {"pdf": dict(pdf_rests), "reading": dict(xml_rests)}
    report["dots"] = {"pdf": pdf_dots, "reading": xml_dots}
    soft = []
    for r in set(pdf_rests) | set(xml_rests):
        if r != "whole" and pdf_rests[r] != xml_rests[r]:
            soft.append(f"{r} rests: {pdf_rests[r]} drawn, {xml_rests[r]} in the reading")
    if pdf_dots != xml_dots:
        soft.append(f"augmentation dots: {pdf_dots} drawn, {xml_dots} in the reading")
    report["rhythm_flags"] = soft
    report["text"] = tc = text_check(staves, texts, xml_path)
    report["ok"] = not report["diffs"] and not report["problems"] and not soft and not tc["lyrics_not_printed"] and not tc["chord_diffs"]
    return report


if __name__ == "__main__":
    r = compare(sys.argv[1], sys.argv[2])
    if "--json" in sys.argv:
        json.dump(r, open(sys.argv[sys.argv.index("--json") + 1], "w"), indent=1)
    print(("PASS" if r["ok"] else "CHECK"), {k: r[k] for k in ("staves", "systems", "pdf_notes", "xml_notes") if k in r}, "fonts", r["fonts"])
    for p in r["problems"]:
        print("  problem:", p)
    for f in r.get("rhythm_flags", []):
        print("  rhythm:", f)
    for d in r["diffs"][:40]:
        print(f"  m{d['reading_measure']} {d['part']}/{d['staff']}: PDF {d['pdf']} vs reading {d['reading']}  at {d['pdf_at']}")
    if "text" in r:
        t = r["text"]
        print(f"  text: {t['lyric_words_reading']} lyric words in the reading; chords {t['chords_pdf']} printed, {t['chords_reading']} in the reading")
        if t["lyrics_not_printed"]:
            print("  lyric words in the reading that are not printed:", t["lyrics_not_printed"])
        for c in t["chord_diffs"][:15]:
            print(f"  chords: PDF {c['pdf']} vs reading {c['reading']} (after {c['after']})")
        print("  printed words the reading does not hold as lyrics (titles, credits, directions are expected here):", " ".join(t["printed_not_in_reading"]))
    if len(r["diffs"]) > 40:
        print(f"  ... {len(r['diffs'])} differences in all")
