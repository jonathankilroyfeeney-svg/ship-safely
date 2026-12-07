# ship-safely demo app

A tiny Netlify app (one page and one function, `/api/health`) used to try ship-safely end to end.
It has no dependencies.

- `npm test` runs the unit tests and writes a JUnit report to `reports/junit/`.
- `npm run build` copies the site into `dist/`. On CI (`CI=true`) it also writes the commit being
  built into `src/build-info.mjs`, so `/api/health` can report it on a prebuilt deploy, where
  Netlify sets no commit variable. Locally that file keeps its empty default.
- `npm start` serves `dist/` and `/api/health` on `$PORT` (default 3000).

To try ship-safely with it, copy this folder into a new repository of your own and run the
skill's Setup mode there.
