// Checks the built site for regressions that were fixed by hand and then left
// unenforced:
//   - 9219007 normalized internal hrefs to trailingSlash: 'always' after a
//     one-time scan of dist ("verified: no slashless internal hrefs remain")
//   - e9d034d / PR #53 rewrote wikilink hrefs to /blog/<slug>/; the unit test
//     drives the plugin directly, so removing it from astro.config.ts still
//     ships the raw page name (e.g. Disappointed%20with%20Claude%20Projects)
//   - 365c097 stopped spreading frontmatter into RSS items, which had shipped
//     a feed with no <pubDate>, <description>, or <category>
//   - dd7e72c moved site fonts to subsetted woff2 and left the unsubsetted
//     TTFs in public/fonts/, still referenced by the Level Editor splash

import { before, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { slug } from 'github-slugger';
import rss from '@astrojs/rss';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const distDir = join(repoRoot, 'dist');

before(() => {
  const built = spawnSync('npm', ['run', 'build'], { cwd: repoRoot, encoding: 'utf8' });
  if (built.status !== 0) {
    throw new Error(`npm run build exited ${built.status}\n${built.stdout}\n${built.stderr}`);
  }
});

function walk(dir, predicate) {
  const found = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) found.push(...walk(path, predicate));
    else if (predicate(path)) found.push(path);
  }
  return found;
}

function hrefs(html) {
  return [...html.matchAll(/\bhref\s*=\s*(?:"([^"]*)"|'([^']*)')/g)].map(
    (match) => match[1] ?? match[2],
  );
}

// 9219007: directory routes must end in `/` and resolve to a built index.html.
// A file href (favicon, sitemap, font, hashed asset) must exist on disk.
function internalHrefIssues(html, dist) {
  const issues = [];
  for (const href of hrefs(html)) {
    if (!href.startsWith('/') || href.startsWith('//')) continue;
    const pathOnly = href.split('#')[0].split('?')[0];
    if (pathOnly.endsWith('/')) {
      const index = join(dist, pathOnly.slice(1), 'index.html');
      if (!existsSync(index)) {
        issues.push(
          `${href} does not resolve to a built page — internal routes are /path/index.html under dist/`,
        );
      }
      continue;
    }
    const base = pathOnly.slice(pathOnly.lastIndexOf('/') + 1);
    if (base.includes('.')) {
      if (!existsSync(join(dist, pathOnly.slice(1)))) {
        issues.push(`${href} points at a file that was not built into dist/`);
      }
      continue;
    }
    issues.push(
      `${href} is missing a trailing slash — pin internal links to trailingSlash: 'always' (astro.config.ts), e.g. ${pathOnly}/`,
    );
  }
  return issues;
}

function markdownBody(markdown) {
  return markdown.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, '').replace(/```[\s\S]*?```/g, '');
}

function wikilinks(markdown) {
  const links = [];
  for (const match of markdownBody(markdown).matchAll(
    /\[\[([^\[\]|#]+?)(?:#[^\[\]|]+)?(?:\|([^\[\]]+))?\]\]/g,
  )) {
    links.push({ target: match[1].trim(), alias: match[2]?.trim() ?? null });
  }
  return links;
}

// e9d034d: a wikilink href is /blog/<github-slugger slug>/, never the raw title.
function wikilinkIssues(markdown, html) {
  const issues = [];
  for (const href of hrefs(html)) {
    if (/^https?:|^mailto:|^#/.test(href)) continue;
    if (href.includes('%20') || /\s/.test(href)) {
      issues.push(
        `href "${href}" is an unresolved wikilink — keep wikilinkResolver in astro.config.ts markdown.mdastPlugins so it renders as /blog/<slug>/`,
      );
    }
  }
  for (const link of wikilinks(markdown)) {
    const expected = `/blog/${slug(link.target)}/`;
    if (!html.includes(`href="${expected}"`) && !html.includes(`href='${expected}'`)) {
      issues.push(
        `[[${link.target}]] rendered without ${expected} — wikilinkResolver must stay wired in astro.config.ts (and set options.position)`,
      );
    }
  }
  return issues;
}

function rssItems(xml) {
  return [...xml.matchAll(/<item>([\s\S]*?)<\/item>/g)].map((match) => match[1]);
}

function decodeXml(value) {
  return value
    .replace(/&apos;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&gt;/g, '>')
    .replace(/&lt;/g, '<')
    .replace(/&amp;/g, '&');
}

// 365c097: items need the RSS fields, not a spread of frontmatter (date/tags).
function rssFieldIssues(xml) {
  const items = rssItems(xml);
  if (items.length === 0) return ['RSS feed has no <item> — src/pages/rss.xml.ts must emit one per post'];
  const issues = [];
  for (const item of items) {
    const title = item.match(/<title>([^<]*)<\/title>/)?.[1] ?? '(untitled)';
    const link = item.match(/<link>([^<]*)<\/link>/)?.[1];
    if (!link) {
      issues.push(`RSS item "${decodeXml(title)}" has no <link>`);
    } else {
      const pathname = new URL(link, 'https://jorgeherrera.me').pathname;
      if (!pathname.endsWith('/')) {
        issues.push(
          `RSS link ${link} is missing a trailing slash — emit /blog/<id>/ from src/pages/rss.xml.ts`,
        );
      }
    }
    if (!/<pubDate>[^<]+<\/pubDate>/.test(item)) {
      issues.push(
        `RSS item "${decodeXml(title)}" has no <pubDate> — map post.data.date to pubDate; do not spread frontmatter`,
      );
    }
    if (!/<description>[^<]+<\/description>/.test(item)) {
      issues.push(
        `RSS item "${decodeXml(title)}" has no <description> — map generateExcerpt() to description; do not spread frontmatter`,
      );
    }
  }
  return issues;
}

function frontmatter(markdown) {
  return markdown.match(/^---\r?\n([\s\S]*?)\r?\n---/)?.[1] ?? '';
}

function postTitle(markdown) {
  const match = frontmatter(markdown).match(/^title:\s*(?:"([^"]*)"|'([^']*)'|(.+))\s*$/m);
  return (match?.[1] ?? match?.[2] ?? match?.[3] ?? '').trim();
}

function postTags(markdown) {
  const lines = frontmatter(markdown).split('\n');
  const tags = [];
  let inTags = false;
  for (const line of lines) {
    if (/^tags:\s*$/.test(line)) {
      inTags = true;
      continue;
    }
    if (!inTags) continue;
    const item = line.match(/^\s+-\s+(.+)\s*$/);
    if (!item) break;
    tags.push(item[1].replace(/^["']|["']$/g, '').trim());
  }
  return tags.filter(Boolean);
}

// dd7e72c: site fonts are subsetted woff2. A .ttf under public/ is the leftover.
function fontFileIssues(files) {
  return files
    .filter((file) => file.toLowerCase().endsWith('.ttf'))
    .map(
      (file) =>
        `${file} is an unsubsetted TTF — delete it. Site pages use the woff2 files in src/assets/fonts/ via Astro's fonts API; /admin/index.html must point at public/fonts/*.woff2`,
    );
}

function fontFaceUrls(css) {
  return [...css.matchAll(/url\(\s*['"]?([^'")]+)['"]?\s*\)/g)].map((match) => match[1]);
}

const PRE_TRAILING_SLASH_HEADER = `<a href="/blog">BLOG</a>
<a href="/tags">TAGS</a>
<a href="/about">ABOUT</a>`;

test('regression: slashless nav from 9219007 is rejected, the slashed form is not', () => {
  const slashless = internalHrefIssues(PRE_TRAILING_SLASH_HEADER, distDir);
  assert.deepEqual(
    slashless.map((issue) => issue.slice(0, issue.indexOf(' '))).sort(),
    ['/about', '/blog', '/tags'],
  );

  const slashed = PRE_TRAILING_SLASH_HEADER.replaceAll('">', '/">');
  const fakeDist = join(repoRoot, 'dist');
  // The slashed hrefs are real routes once the build in before() has run.
  assert.deepEqual(internalHrefIssues(slashed, fakeDist), []);
});

test('regression: raw wikilink hrefs from PR #53 are rejected', () => {
  const markdown = '[[Disappointed with Claude Projects|disappointed from the very beginning]]';
  const broken = '<a href="Disappointed%20with%20Claude%20Projects">disappointed from the very beginning</a>';
  const fixed = '<a href="/blog/disappointed-with-claude-projects/">disappointed from the very beginning</a>';

  assert.match(wikilinkIssues(markdown, broken).join('\n'), /unresolved wikilink/);
  assert.match(wikilinkIssues(markdown, broken).join('\n'), /\/blog\/disappointed-with-claude-projects\//);
  assert.deepEqual(wikilinkIssues(markdown, fixed), []);
});

test('regression: spreading frontmatter into RSS items (365c097) drops pubDate and description', async () => {
  const response = await rss({
    title: 'Jorge Herrera',
    description: 'Welcome to my website!',
    site: 'https://jorgeherrera.me',
    items: [
      {
        title: 'Definitely disappointed with Claude Projects',
        date: new Date('2026-10-13'),
        tags: ['Claude'],
        link: '/blog/definitely-disappointed-with-claude-projects/',
      },
    ],
  });
  const xml = await response.text();
  const issues = rssFieldIssues(xml);
  assert.match(issues.join('\n'), /no <pubDate>/);
  assert.match(issues.join('\n'), /no <description>/);
  assert.equal(xml.includes('<category>'), false);

  const fixed = await rss({
    title: 'Jorge Herrera',
    description: 'Welcome to my website!',
    site: 'https://jorgeherrera.me',
    items: [
      {
        title: 'Definitely disappointed with Claude Projects',
        pubDate: new Date('2026-10-13'),
        description: 'So I really gave it a try.',
        categories: ['Claude'],
        link: '/blog/definitely-disappointed-with-claude-projects/',
      },
    ],
  });
  assert.deepEqual(rssFieldIssues(await fixed.text()), []);
});

test('regression: the TTFs dd7e72c left in public/fonts/ are rejected', () => {
  const issues = fontFileIssues([
    'public/fonts/PressStart2P-Regular.ttf',
    'public/fonts/SourceCodePro-VariableFont_wght.ttf',
    'public/fonts/press-start-2p-latin-400.woff2',
  ]);
  assert.equal(issues.length, 2);
  assert.match(issues.join('\n'), /PressStart2P-Regular\.ttf/);
  assert.match(issues.join('\n'), /SourceCodePro-VariableFont_wght\.ttf/);
});

test('built HTML uses trailing slashes and every internal href resolves', () => {
  const pages = walk(distDir, (path) => path.endsWith('.html'));
  assert.ok(pages.length > 10, 'expected the production build under dist/');
  const issues = pages.flatMap((page) =>
    internalHrefIssues(readFileSync(page, 'utf8'), distDir).map((issue) => `${page}: ${issue}`),
  );
  assert.deepEqual(issues, []);
});

test('built posts resolve every [[wikilink]] to /blog/<slug>/', () => {
  const posts = walk(join(repoRoot, 'src/content/blog'), (path) => extname(path).toLowerCase() === '.md');
  const issues = [];
  for (const post of posts) {
    const id = slug(post.slice(post.lastIndexOf('/') + 1).replace(/\.md$/i, ''));
    const htmlPath = join(distDir, 'blog', id, 'index.html');
    if (!existsSync(htmlPath)) {
      issues.push(`${post} did not build to /blog/${id}/`);
      continue;
    }
    for (const issue of wikilinkIssues(readFileSync(post, 'utf8'), readFileSync(htmlPath, 'utf8'))) {
      issues.push(`${id}: ${issue}`);
    }
  }
  assert.deepEqual(issues, []);
});

test('built RSS items have pubDate, description, a trailing-slash link, and categories for tagged posts', () => {
  const xml = readFileSync(join(distDir, 'rss.xml'), 'utf8');
  assert.deepEqual(rssFieldIssues(xml), []);

  const posts = walk(join(repoRoot, 'src/content/blog'), (path) => extname(path).toLowerCase() === '.md');
  const items = rssItems(xml);
  assert.equal(items.length, posts.length, 'every post must be an RSS item — see src/pages/rss.xml.ts');

  for (const post of posts) {
    const title = postTitle(readFileSync(post, 'utf8'));
    const tags = postTags(readFileSync(post, 'utf8'));
    if (tags.length === 0) continue;
    const item = items.find((candidate) => decodeXml(candidate.match(/<title>([^<]*)<\/title>/)?.[1] ?? '') === title);
    assert.ok(item, `RSS feed is missing "${title}"`);
    assert.match(
      item,
      /<category>/,
      `RSS item "${title}" dropped its tags — map post.data.tags to categories in src/pages/rss.xml.ts`,
    );
    const link = item.match(/<link>([^<]*)<\/link>/)[1];
    const pathname = new URL(link).pathname;
    assert.equal(
      existsSync(join(distDir, pathname.slice(1), 'index.html')),
      true,
      `${link} does not match a built post`,
    );
  }
});

test('sitemap page URLs end with a trailing slash', () => {
  const sitemaps = readdirSync(distDir).filter((name) => /^sitemap-\d+\.xml$/.test(name));
  assert.ok(sitemaps.length > 0, 'expected dist/sitemap-0.xml from @astrojs/sitemap');
  const issues = [];
  for (const name of sitemaps) {
    const xml = readFileSync(join(distDir, name), 'utf8');
    for (const match of xml.matchAll(/<loc>([^<]+)<\/loc>/g)) {
      if (!new URL(match[1]).pathname.endsWith('/')) issues.push(match[1]);
    }
  }
  assert.deepEqual(issues, []);
});

test('public/ ships no leftover TTF, and the Level Editor splash uses a real woff2', () => {
  const publicFiles = walk(join(repoRoot, 'public'), (path) => statSync(path).isFile()).map((path) =>
    path.slice(repoRoot.length + 1),
  );
  assert.deepEqual(fontFileIssues(publicFiles), []);

  const admin = readFileSync(join(repoRoot, 'public/admin/index.html'), 'utf8');
  const urls = fontFaceUrls(admin);
  assert.ok(urls.length > 0, 'public/admin/index.html must declare the splash font');
  for (const url of urls) {
    assert.match(
      url,
      /\.woff2$/,
      `${url} must be a subsetted woff2 — /admin is static HTML, so point @font-face at public/fonts/*.woff2 (the same bytes as src/assets/fonts/)`,
    );
    assert.equal(url.startsWith('/'), true, `${url} must be a root-relative public/ URL`);
    assert.equal(existsSync(join(repoRoot, 'public', url.slice(1))), true, `${url} is not in public/`);
  }

  const home = readFileSync(join(distDir, 'index.html'), 'utf8');
  assert.match(home, /rel="preload"/);
  assert.match(home, /\.woff2/);
  assert.equal(home.includes('.ttf'), false, 'site pages must not reference a TTF — fonts come from Astro\'s fonts API');
});
