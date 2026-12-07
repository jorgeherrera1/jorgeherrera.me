// .github/copilot-instructions.md is what GitHub Copilot reads before CLAUDE.md.
// The file written in dbe2563 (and trimmed in 1ca5fbf) still describes Astro 5,
// rss.xml.js, astro.config.mjs, and tells the agent not to run tests. CI has
// run npm test since e96e2b8. This fails if those sentences come back.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const instructions = readFileSync(
  join(dirname(fileURLToPath(import.meta.url)), '..', '.github/copilot-instructions.md'),
  'utf8',
);

const banned = [
  ['do not attempt to run tests', 'run `npm test` — it is the regression suite'],
  ['Astro 5', 'this site is Astro 7; follow CLAUDE.md'],
  ['rss.xml.js', 'the feed is src/pages/rss.xml.ts'],
  ['astro.config.mjs', 'config is astro.config.ts'],
  ['No additional build/test automation', 'CI runs npm run check, npm test, and npm run build'],
  ['@astrojs/mdx', 'posts are .md only; do not add MDX'],
];

test('copilot instructions do not revive the pre-Astro-7 workflow', () => {
  for (const [phrase, fix] of banned) {
    assert.equal(
      instructions.includes(phrase),
      false,
      `remove "${phrase}" from .github/copilot-instructions.md — ${fix}`,
    );
  }
  assert.match(instructions, /CLAUDE\.md/, 'point Copilot at CLAUDE.md instead of a second architecture doc');
  assert.match(instructions, /npm test/, 'tell Copilot to run npm test');
  assert.match(instructions, /npm run check/);
  assert.match(instructions, /npm run build/);
});
