// Scales a recipe written as plain text, one ingredient per line.
// "298 g corn flour" scales; "salt to taste" and "2% milk" stay as they are.
// A line ending in ":" is a heading. "Filling (for 19):" says that part makes 19 servings by itself.
const FRACTIONS = { '¼': 0.25, '½': 0.5, '¾': 0.75, '⅓': 1 / 3, '⅔': 2 / 3, '⅛': 0.125 };
const NUMBER = '(?:\\d+\\s+\\d+/\\d+|\\d+/\\d+|\\d+\\s*[¼½¾⅓⅔⅛]|[¼½¾⅓⅔⅛]|\\d+(?:[.,]\\d+)?)';
const LINE = new RegExp(`^((?:about|around|approx\\.?|~)\\s*)?(${NUMBER})(?:(\\s*[-–]\\s*|\\s+to\\s+)(${NUMBER}))?(?![\\d.,/]*\\s*%)(?!\\d)(.*)$`, 'i');

function toNumber(text) {
  const t = text.trim();
  const glyph = /^(\d*)\s*([¼½¾⅓⅔⅛])$/.exec(t);
  if (glyph) return Number(glyph[1] || 0) + FRACTIONS[glyph[2]];
  const slash = /^(?:(\d+)\s+)?(\d+)\/(\d+)$/.exec(t);
  if (slash) return Number(slash[1] || 0) + slash[2] / slash[3];
  return Number(/,\d{3}$/.test(t) ? t.replace(',', '') : t.replace(',', '.'));
}
export function amountText(n, weighed) {
  if (weighed) return String(n >= 10 ? Math.round(n) : Math.round(n * 10) / 10 || '<0.1');
  const whole = Math.floor(n + 0.04), rest = n - whole;
  if (Math.abs(rest) <= 0.04 && whole) return String(whole);
  for (const [glyph, value] of Object.entries(FRACTIONS)) if (Math.abs(rest - value) <= 0.02) return (whole || '') + glyph;
  return String(Math.round(n * (n < 1 ? 100 : 10)) / (n < 1 ? 100 : 10));
}
export function scaleIngredients(text, makes, wanted) {
  let factor = wanted / makes;
  return text.split('\n').map((l) => l.replace(/^\s*[-•*]\s+/, '').trim()).filter(Boolean).map((line) => {
    if (line.endsWith(':')) {
      const part = /^(.*?)\s*\(for ([\d.,]+)\):$/i.exec(line);
      const count = part ? toNumber(part[2]) : makes;
      factor = wanted / (count > 0 ? count : makes);
      return { heading: part ? part[1] : line.slice(0, -1) };
    }
    const m = LINE.exec(line);
    if (!m) return { text: line };
    const [, about = '', first, dash = '', second, rest] = m;
    const weighed = /^\s*(g|kg|mg|ml|l|grams?|oz|lbs?)\b/i.test(rest);
    const scaled = [first, second].filter(Boolean).map((x) => amountText(toNumber(x) * factor, weighed));
    return { amount: about + scaled.join(dash), text: rest };
  });
}
