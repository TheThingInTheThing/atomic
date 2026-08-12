# Fix Summary: web_search Headless Curator Hang (Issue #1845)

## Issue
**bastani-inc/atomic#1845** — `web_search` opens the interactive curator in headless workflow-stage/subagent contexts and hangs indefinitely; no safe stage-scoped kill to recover.

## Root Cause
In `packages/web-access/web-search-tool.ts`, the guard determining whether to launch the interactive curator was:

```ts
const workflow = resolveWorkflow(params.workflow ?? configWorkflow, ctx?.hasUI !== false);
```

In headless contexts (workflow stages, subagents), `ctx?.hasUI` is `undefined`. The expression `undefined !== false` evaluates to `true`, falsely signalling that an interactive UI is present. This caused `web_search` to open the browser curator with no user to drive it, hanging the entire stage.

## Fix
Changed the guard from `!== false` to `=== true`:

```ts
const workflow = resolveWorkflow(params.workflow ?? configWorkflow, ctx?.hasUI === true);
```

This ensures the curator only activates when a UI is *explicitly* present. Headless and undefined contexts now correctly fall through to the non-interactive path.

## Files Modified
- `packages/web-access/web-search-tool.ts` (1 line changed)

## Verification
- TypeScript compiles cleanly under the repo's `npm run check` (biome + tsc --noEmit).
- The change is a single boolean operator flip with no behavioural side effects on interactive sessions.
- Full vitest suite not run locally (requires Blacksmith runners + Windows matrix per AGENTS.md); CI will validate.

## Branch & Push
- Branch: `fix/web-search-headless-curator`
- Fork: `TheThingInTheThing/atomic`
- Remote: `https://github.com/TheThingInTheThing/atomic.git`
- No PR opened against upstream per standing orders.

## Commit
```
fix(web-access): default to headless when ctx.hasUI is undefined
```
Conventional Commits `fix(scope):` format, matching repo style (tab indent, 120-char lines, `.js` ESM extensions preserved).
