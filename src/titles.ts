/** Display titles, shared by the Worker and the page */
const SMALL = new Set(['a', 'an', 'and', 'as', 'at', 'by', 'for', 'from', 'in', 'of', 'on', 'or', 'the', 'to', 'vs', 'with']);

const ITEMS: [RegExp, (m: RegExpMatchArray) => string][] = [
  [/^lec(?:ture)?[-_ ]?0*(\d+)(?:and0*(\d+))?(?:[_-]0*(\d+))?$/i, m => `Lecture ${m[1]}${m[2] ? '–' + m[2] : ''}${m[3] ? `, part ${m[3]}` : ''}`],
  [/^lecture-0*(\d+)(?:-version-\d+)?[_-]transcript$/i, m => `Lecture ${m[1]} transcript`],
  [/^lecnote0*(\d+)$/i, m => `Lecture notes ${m[1]}`],
  [/^rec(?:itation)?0*(\d+)(matlab)?$/i, m => `Recitation ${m[1]}${m[2] ? ' (MATLAB)' : ''}`],
  [/^(?:assn|assignment|hw|homework)[_ ]?0*(\d+)(?:[_ ]?sol(?:ution)?s?)?$/i, m => `Assignment ${m[1]}`],
  [/^pset0*(\d+)(?:[_ ]?sol(?:ution)?s?)?$/i, m => `Problem set ${m[1]}`],
  [/^mid[_ ]?term$/i, () => 'Midterm'],
  [/^final(?:[_ ]?exam)?$/i, () => 'Final exam'],
  [/^case[_ ]?study0*(\d+)$/i, m => `Case study ${m[1]}`],
  [/^part[_ ]?0*(\d+)$/i, m => `Part ${m[1]}`],
];

function courseItem(code: string): string {
  let c = code.replace(/\.pdf$/i, '');
  // course-code prefixes: MIT14_384F13_, MIT15_070JF13_, mit18_642_f24_, 18642-, 15433_, AFE_
  c = c.replace(/^mit\d+_[a-z0-9]+?_?[fs]\d\d_/i, '').replace(/^\d{5}[-_]/, '').replace(/^afe_/i, '');
  const sol = /[_ ]?sol(?:ution)?s?$/i.test(c) && !/^sol/i.test(c);
  const base = sol ? c.replace(/[_ ]?sol(?:ution)?s?$/i, '') : c;
  for (const [re, f] of ITEMS) { const m = base.match(re); if (m) return f(m) + (sol ? ' (solutions)' : ''); }
  if (/^[A-Za-z0-9_-]{11}$/.test(c) && /[A-Z]/.test(c) && /[a-z]/.test(c) && !/_/.test(c)) return 'Video transcript';
  // MIT 15.433 style: 154337capm2 / 1543317creditrisk1 -> "capm 2" / "creditrisk 1"
  const m = c.match(/^15433(\d{1,2})([a-z]+?)(\d*)$/i);
  if (m) return `Lecture ${m[1]}: ${m[2]}${m[3] ? ' ' + m[3] : ''}`;
  return c.replace(/[_-]+/g, ' ').trim();
}

export function niceTitle(t: string, source = ''): string {
  let s = (t || '').replace(/^[0-9a-f]{20,}_?\d*_?/, '') || t || '';
  const course = source.replace(/^Courses\\/, '');
  if (/^Courses\\/.test(source) || /^(MIT|Oxford)\b/.test(course)) {
    const item = courseItem(s);
    return course ? `${course}: ${item[0].toUpperCase()}${item.slice(1)}` : item;
  }
  s = s.replace(/_/g, ' ').replace(/\s*-\s+/g, ': ').replace(/-$/, '?').replace(/\s+/g, ' ').trim();
  if (s.length > 12 && !/[a-z]/.test(s)) s = s.toLowerCase().replace(/[a-z][a-z'’]*/g, (w, i) => (i && SMALL.has(w) ? w : w[0].toUpperCase() + w.slice(1)));
  return s;
}
