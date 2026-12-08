# Contributing

Open pull requests against `taquito-patches`. Keep each change to one concern
and explain its user-visible impact. Keep formatting-only changes separate from
behavior changes.

If you port behavior from a published `octez.connect` release or another
external source, record the source release or commit in the commit message and
pull request. Prefer targeted fixes with tests over bulk syncs.

## Checks

The steps in `.github/workflows/ci.yml` are the required checks. Each one is an
npm script in `package.json` or a `node --test` run. `lint:new` and `typecheck`
read the declarations that `npm run build` produces, so build first.

## Judgment calls the checks cannot make

- When an `eslint-disable` comment stays because of a compatibility
  requirement, give the reason after `--`.
- Type test spies with the real asynchronous method signature. A fixture that
  deliberately passes an async callback through a void contract needs a local,
  explained exception, and its assertions must still check the rejection
  handling.
- Keep the compiler-only negative fixtures inside their typecheck targets. Do
  not exclude them to make a check pass.
