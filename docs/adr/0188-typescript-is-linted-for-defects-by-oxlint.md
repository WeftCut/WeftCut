---
status: accepted
---

# TypeScript is linted for defects by oxlint

Date: 2026-11-29

## Context

The Rust and Go halves of `npm run check` have linters (Clippy with
`-D warnings`, `go vet`); the TypeScript half had `tsc -b` and knip only. The
compiler does not see a promise nobody awaits, a hook called after an early
return, or a sandboxed preload importing a main-process Electron module: the
last type-checks, since `electron`'s types cover both processes, and is
`undefined` at run time.

The desktop app compiles with TypeScript 7, the native compiler.
typescript-eslint, which carries ESLint's type-aware rules, supports only
TypeScript below 6.1. oxlint's type-aware rules run on tsgolint, which is built
on TypeScript 7 and reads the existing composite tsconfigs and project
references unchanged.

## Decision

`apps/desktop/.oxlintrc.json` lints `src` with type information. It enables
rules that find defects, not style:

- `typescript/no-floating-promises`, `typescript/await-thenable`, and
  `typescript/no-misused-promises` without its void-return check. A promise
  that is deliberately not awaited is marked `void`, as the code already did.
- `react/rules-of-hooks`.
- `no-restricted-imports` per process: `src/renderer` and `src/shared` import
  nothing from `electron`; `src/preload` imports only the renderer-side
  modules it uses.

Every rule is an error, and a rule joins only at zero findings, so the gate
never carries a backlog or warnings that nobody reads. The rule categories
stay off: each rule is chosen by name.

`npm run lint` runs it. `npm run check` runs it after the typecheck, and the
`checks` job of `electron-ci.yml` runs the same step, with findings as PR
annotations. `oxlint-tsgolint`'s version names the TypeScript version it
embeds, so it moves with the `typescript` devDependency.

## Consequences

- A new rule means fixing its findings in the same change that enables it.
- `e2e/` and `scripts/` are not linted yet.
- The `eslint-disable` comments already in `src` name rules that are not
  enabled, so they suppress nothing; they are removed separately.
- A rule oxlint lacks would need a JS plugin, whose API is alpha; a check
  owned by the repo, such as `scripts/fixed-waits.mjs`, stays the way to
  enforce an invariant specific to this codebase.
