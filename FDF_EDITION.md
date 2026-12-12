# FDF partner edition

The same code builds a second app for the Fondation de France delivery team.

Build with:

```
VITE_EDITION=fdf
VITE_BASE=/
VITE_SUPABASE_URL=<FDF Supabase project URL>
VITE_SUPABASE_ANON_KEY=<FDF project anon key>
```

What changes in that build (see `src/lib/edition.ts`):

- Runs only against its own Supabase project. The build refuses to start without the two
  Supabase variables, so it can never fall back to the internal project.
- Email + password sign-in (one shared partner login), no Microsoft SSO.
- No commercials: Financials, Margin Calculator, Concierge Billing tab, account billing
  model / monthly rate / billing history, and the ticket "Bill in" month are hidden; the
  financial reveal toggle is gone and masked values can never be revealed.
- Staffing, recruiting and T&M modules (TA, India / Global T&M, Vendors) and the Dialer
  are left out; their routes redirect to Home.

The default build (no `VITE_EDITION`) is unchanged.
