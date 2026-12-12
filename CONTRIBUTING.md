# Contributing

Thanks for helping out! First time here? **Please note we enforce** [commit message conventions](#commit-message).

Quick CLA runs on Node.js 26. Set up a clone and run every check before you open a pull request:

```sh
npm ci
npx lefthook install   # once per clone, since npm skips Lefthook's install script
npm run check          # typecheck, lint, format check and tests
```

If the format check fails, `npm run fmt` fixes it.

### Commit message

Lefthook checks each message against [Conventional Commits](https://www.conventionalcommits.org/en/v1.0.0/) as you commit.

```text
fix(webhook): reject invalid signatures
^-^ ^-----^   ^-----------------------^
|   |         |
|   |         +-> Summary in the imperative mood.
|   |
|   +-----------> Optional scope.
|
+---------------> Type: build, chore, ci, docs, feat, fix, perf, refactor, revert, style, or test.
```

Use the body to explain why you made the change when the diff doesn't show it.

### GitHub Actions

Pin every action in `.github/workflows/` to a full 40-character commit SHA, with its version in a comment.
