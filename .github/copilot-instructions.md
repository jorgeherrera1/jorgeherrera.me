# Copilot instructions

CLAUDE.md at the repo root is the source of truth for this site. Follow it.

Before finishing a change, run:

- `npm run check`
- `npm test`
- `npm run build`

`npm test` is the regression suite (`node --test` on `scripts/**/*.test.js`). CI runs these three commands on every pull request.
