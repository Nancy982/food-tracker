import { test } from 'node:test';
import assert from 'node:assert/strict';
import { scaleIngredients } from '../docs/scale.js';
const one = (line, makes, wanted) => { const [r] = scaleIngredients(line, makes, wanted); return (r.amount || '') + r.text; };
test('amounts scale', () => {
  for (const [line, half] of [['300 g flour', '150 g flour'], ['5 g salt', '2.5 g salt'], ['1/2 onion', '¼ onion'], ['1 ½ cups milk', '¾ cups milk'],
    ['1 1/2 cups milk', '¾ cups milk'], ['2 eggs', '1 eggs'], ['~40 g onion', '~20 g onion'], ['about 1,000 g rice', 'about 500 g rice'], ['2,5 g yeast', '1.3 g yeast'],
    ['8-12 g oil', '4-6 g oil'], ['2 to 4 limes', '1 to 2 limes'], ['- 100 ml water', '50 ml water']]) assert.equal(one(line, 2, 1), half);
});
test('lines without an amount stay the same', () => {
  for (const line of ['salt to taste', '2% milk', '100% cocoa', 'Less than 1 g chile']) assert.equal(one(line, 2, 1), line);
});
test('a part with its own count scales by that count', () => {
  const r = scaleIngredients('100 g dough\n\nFilling (for 20):\n800 g chicken\nTo serve:\n10 limes', 10, 5);
  assert.deepEqual(r.map((x) => x.heading || x.amount), ['50', 'Filling', '200', 'To serve', '5']);
});
