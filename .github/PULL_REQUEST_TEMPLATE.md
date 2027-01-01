## Summary

- **Protocol / Slug:**
- **Adapter ID(s) added or updated:**
- **Change type:** New network / Stage upgrade / Bug fix / Token accrual update

## Evidence (Required)

Paste the exact output of running your adapter live locally:

```bash
npm run test:adapter -- <slug-or-adapter-id>
```

## Verification Checklist

- [ ] Keyless & read-only — zero API keys, zero `process.env`, zero secrets.
- [ ] All HTTP requests go through `../http.ts` (`fetchRaw` / `fetchJson`), with zero forbidden imports.
- [ ] Honest data classification: `observed` vs. `derived` vs. `claimed` never conflated; unknown stays `null` (never `0`).
- [ ] Cache prefill vs. uncached tokens and buyer spend vs. emissions are explicitly separated if present.
- [ ] `npm run check` passes locally (`typecheck` + `check:security` + `test:adapter --offline`).
