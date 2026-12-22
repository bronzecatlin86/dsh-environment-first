# Feature map template

A feature map tells an agent what a user can see and where to reach it, so verification can start from the user's side instead of the diff. Keep it short and update it with the UI.

```markdown
# Feature map

| Feature | How a user reaches it | Key selectors / shortcuts | How to verify | Notes |
|---|---|---|---|---|
| Send a message | New task screen → type in composer → Enter | `[data-test="composer"]`, `Enter` | Type, send, expect an assistant reply | Runs against the local dev server |
| Search | Sidebar → Search (Ctrl+K) | `[role="dialog"]`, `Ctrl+K` | Open with shortcut, query a known title | |
| Settings → Model | Settings → Model | `#model-select` | Change model, reopen, value persists | |
```

## How to use it

- Verify each feature a change touches by following its row, not by reading code top to bottom.
- Prefer user-visible labels, roles and shortcuts over brittle implementation details; add test ids when nothing stable exists.
- For an app with no map yet, create rows only for features the current task needs, then add more as you verify.
- Delete or update rows when a feature changes; a stale map is worse than no map.

Ask the user for the product's user-visible entry points when you cannot start the app, or when no server or browser is available in the current environment.
