# Learning more about Effect

This repository uses the Effect TypeScript library.

Before writing any Effect code, first read `node_modules/effect/AGENTS.md`
**completely**, and follow the links in the file when required.

If you need to learn more about particular Effect APIs and concepts that the
guide doesn't cover, search through the source code in `node_modules/effect/src`.

# Code style

Match the existing code, and change a pattern everywhere or nowhere. The bullets below are settled. When other approaches conflict, the earlier rule wins:

1. Effect's guide.
2. Fewer lines after formatting, as long as the code reads on the first pass.
3. Functional style: pure functions and immutable data.

- Name `Effect.fn` spans after the function or `Service.method`.
- Use sequential `yield*` lines inside generators, and reserve `Effect.all` for concurrent work (`{ concurrency: 'unbounded' }`).
- Call `.pipe(...)` when a value has it, and use `pipe(...)` only for plain values.
- Define services with `Context.Service<Self>()(key, { make })` returning `{ ... } as const`, with a `static readonly layer`.
- Read services from the context. Pass plain values as parameters.
- Handle expected tagged errors in the error channel (`Effect.catchTag`, `Effect.catchTags`, `Effect.catchReason`) instead of `Effect.result`.
- Model absence as `Option`. Keep `null` and `undefined` for values that leave the code.
- Mark production object fields `readonly`, and prefer `ReadonlyArray`, `HashSet` and `HashMap` over mutable collections.
- Hoist decoders to module scope, and use `decodeUnknown*` only for `unknown` input.
- Reuse another schema's field only when you need its transformation. Declare plain fields directly.
- `_tag` values and layer values are PascalCase. Layer factories, our own fields and log keys are camelCase. Wire fields keep their wire casing.
- A comment states a constraint or consequence the code can't show, once, next to the code that depends on it.
- Test pure functions through their inputs and outputs, and effects through what external systems observe. Skip what the type checker catches, and test each behaviour once.
- Run `npm run check` before finishing.
