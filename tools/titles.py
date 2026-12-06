"""Python twin of src/titles.ts (display titles from file names). Keep the two in step."""
import re
SMALL = {'a','an','and','as','at','by','for','from','in','of','on','or','the','to','vs','with'}
ITEMS = [
    (r'^lec(?:ture)?[-_ ]?0*(\d+)(?:and0*(\d+))?(?:[_-]0*(\d+))?$', lambda m: f"Lecture {m[1]}" + (f"–{m[2]}" if m[2] else '') + (f", part {m[3]}" if m[3] else '')),
    (r'^lecture-0*(\d+)(?:-version-\d+)?[_-]transcript$', lambda m: f"Lecture {m[1]} transcript"),
    (r'^lecnote0*(\d+)$', lambda m: f"Lecture notes {m[1]}"),
    (r'^rec(?:itation)?0*(\d+)(matlab)?$', lambda m: f"Recitation {m[1]}" + (' (MATLAB)' if m[2] else '')),
    (r'^(?:assn|assignment|hw|homework)[_ ]?0*(\d+)(?:[_ ]?sol(?:ution)?s?)?$', lambda m: f"Assignment {m[1]}"),
    (r'^pset0*(\d+)(?:[_ ]?sol(?:ution)?s?)?$', lambda m: f"Problem set {m[1]}"),
    (r'^mid[_ ]?term$', lambda m: 'Midterm'),
    (r'^final(?:[_ ]?exam)?$', lambda m: 'Final exam'),
    (r'^case[_ ]?study0*(\d+)$', lambda m: f"Case study {m[1]}"),
    (r'^part[_ ]?0*(\d+)$', lambda m: f"Part {m[1]}"),
]
def course_item(code):
    c = re.sub(r'\.pdf$', '', code, flags=re.I)
    c = re.sub(r'^mit\d+_[a-z0-9]+?_?[fs]\d\d_', '', c, flags=re.I); c = re.sub(r'^\d{5}[-_]', '', c); c = re.sub(r'^afe_', '', c, flags=re.I)
    sol = bool(re.search(r'[_ ]?sol(?:ution)?s?$', c, re.I)) and not re.match(r'sol', c, re.I)
    base = re.sub(r'[_ ]?sol(?:ution)?s?$', '', c, flags=re.I) if sol else c
    for rx, f in ITEMS:
        m = re.match(rx, base, re.I)
        if m: return f(m) + (' (solutions)' if sol else '')
    if re.fullmatch(r'[A-Za-z0-9_-]{11}', c) and re.search('[A-Z]', c) and re.search('[a-z]', c) and '_' not in c: return 'Video transcript'
    m = re.match(r'^15433(\d{1,2})([a-z]+?)(\d*)$', c, re.I)
    if m: return f"Lecture {m[1]}: {m[2]}" + (f" {m[3]}" if m[3] else '')
    return re.sub(r'[_-]+', ' ', c).strip()
def nice_title(t, source=''):
    s = re.sub(r'^[0-9a-f]{20,}_?\d*_?', '', t or '') or t or ''
    course = re.sub(r'^Courses\\', '', source)
    if re.match(r'Courses\\', source) or re.match(r'(MIT|Oxford)\b', course):
        it = course_item(s)
        return f"{course}: {it[:1].upper()}{it[1:]}" if course else it
    s = re.sub(r'\s+', ' ', re.sub(r'-$', '?', re.sub(r'\s*-\s+', ': ', s.replace('_', ' ')))).strip()
    if len(s) > 12 and not re.search('[a-z]', s):
        s = re.sub(r"[a-z][a-z'’]*", lambda m: m[0] if m.start() and m[0] in SMALL else m[0][0].upper() + m[0][1:], s.lower())
    return s
