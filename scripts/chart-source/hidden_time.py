"""A bar printed longer than its time signature (free rhythm, no new signature shown) gets a hidden
time signature of its real length, and the printed one is restored, hidden, in the next normal bar.
usage: hidden_time.py file.musicxml   (single-staff parts; rewrites the file)"""
import sys, re
from fractions import Fraction
import xml.etree.ElementTree as ET
p = sys.argv[1]; tree = ET.parse(p); root = tree.getroot(); changed = 0
for part in root.findall("part"):
    div, cur, shown = 1, None, None
    for m in part.findall("measure"):
        a = m.find("attributes")
        if a is not None:
            if a.findtext("divisions"): div = int(a.findtext("divisions"))
            t = a.find("time")
            if t is not None: cur = shown = (int(t.findtext("beats")), int(t.findtext("beat-type")))
        if cur is None: continue
        pos = mx = 0
        for el in m:
            if el.tag == "note" and el.find("chord") is None and el.find("grace") is None: pos += int(el.findtext("duration")); mx = max(mx, pos)
            elif el.tag == "backup": pos -= int(el.findtext("duration"))
            elif el.tag == "forward": pos += int(el.findtext("duration")); mx = max(mx, pos)
        length = Fraction(mx, div)  # in quarters
        want = None
        if length > Fraction(cur[0] * 4, cur[1]):
            f = length / 4
            den = max(f.denominator, 4); want = (int(f * den), den)
        elif cur != shown and length == Fraction(shown[0] * 4, shown[1]):
            want = shown
        elif cur != shown and length != Fraction(cur[0] * 4, cur[1]) and m.get("implicit") != "yes":
            f = length / 4; den = max(f.denominator, 4); want = (int(f * den), den)
        if want and want != cur:
            if a is None:
                a = ET.Element("attributes"); m.insert(0, a)
            t = ET.SubElement(a, "time", {"print-object": "no"})
            ET.SubElement(t, "beats").text = str(want[0]); ET.SubElement(t, "beat-type").text = str(want[1])
            # schema order inside attributes: divisions, key, time, staves, ..., clef
            order = ["footnote", "level", "divisions", "key", "time", "staves", "part-symbol", "instruments", "clef", "staff-details", "transpose"]
            kids = sorted(list(a), key=lambda e: order.index(e.tag) if e.tag in order else 99)
            for k in list(a): a.remove(k)
            a.extend(kids)
            cur = want; changed += 1
            if m.get("implicit") == "yes": del m.attrib["implicit"]
head = open(p).read().split("<score-partwise")[0]
tree.write(p + ".tmp", encoding="unicode")
open(p, "w").write(head + open(p + ".tmp").read())
print("hidden time signatures added:", changed)
