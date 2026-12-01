# review-lint (Portable PR Review Runtime)

Portable subset of `@baynex/review-lint` for running Gemini/OpenAI Decisions PR diff reviews and local incremental architecture reviews across repositories.

## Usage

```sh
npm ci --ignore-scripts --no-audit --no-fund
node bin/review-lint.mjs plan --repo /path/to/project --state-dir /path/to/state
```

For GitHub Actions PR diff review, call `.github/workflows/decisions-pr-review.yml` via `workflow_call` (see [harness/README.md](../harness/README.md)).
