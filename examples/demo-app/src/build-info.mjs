// The commit this build was made from. Empty here: on CI (CI=true), scripts/build.mjs writes the
// commit being built into this file, and the deploy uploads it with the function that imports it.
// A plain checkout and the unit tests use this empty default, so /api/health leaves the commit out.
export const commit = '';
