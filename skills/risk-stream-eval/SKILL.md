---
name: risk-stream-eval
description: Run typecheck, build, tests, multi-jurisdiction risk stream benchmarks, dry-run rubric inspection, and approval-gated report repair in risk-stream-eval.
---

Use this skill when an agent (Claude Code, Codex, or Cursor) needs to verify `risk-stream-eval`, run the fixed multi-jurisdiction risk-stream benchmark suite, inspect a `StreamBatchReport` JSON file against `rubric.json`, or prepare a mechanical repair without guessing non-mechanical fields. Always run `inspect` and dry-run `repair` first, and stop for human approval before passing `--approve` to write any file.

## Steps

1. **Typecheck TypeScript sources**
   - Command: `npm run typecheck`
   - Good result: exits `0` with no compiler errors.

2. **Build compiled JavaScript into `dist/`**
   - Command: `npm run build`
   - Good result: exits `0` and updates `dist/verify_repair.js` and `dist/eval-cli.js`.

3. **Run the Vitest unit test suite**
   - Command: `npm test`
   - Good result: exits `0` and all test files pass.

4. **Run the benchmark evaluation suite**
   - Command: `npm run eval`
   - Good result: exits `0` and prints JSON with `guardedPassRate: 1`, `channelBenchmark`, `gatewayBenchmark`, `triageBenchmark`, and `lifecycleBenchmark` passing.

5. **Inspect a report fixture (read-only dry-run)**
   - Command: `node scripts/skill_cli.mjs inspect --fixture skills/risk-stream-eval/fixtures/sample_report.json`
   - Good result: exits `0` and prints JSON containing `score`, `passed`, `findings`, and `humanIssues` without changing any file on disk.

6. **Dry-run mechanical repair, then stop for approval before writing**
   - Dry-run command: `node scripts/skill_cli.mjs repair --fixture skills/risk-stream-eval/fixtures/sample_report.json`
   - Good result: prints `initialScore`, `finalScore`, `passed`, `wroteFiles: false`, and any `humanIssues` that must not be guessed.
   - Only after explicit user approval, write the repaired report and JSONL ledger:
     `node scripts/skill_cli.mjs repair --fixture skills/risk-stream-eval/fixtures/sample_report.json --approve --out /tmp/repaired_report.json --ledger /tmp/repair_ledger.jsonl`
