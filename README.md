# Food log

A private log of food and drink: name, portion, calories, fiber, protein and time, with a total for each day a search for past portions, and recipes that scale to the amount you want to make.

- `docs/` is the app, published with GitHub Pages. It contains no entries.
- `supabase/schema.sql` creates the database table, its privacy rules and the sync function.
- Entries live in Supabase, with a copy on each signed-in device so the app works offline.

## Set up

1. Create a Supabase project and run `supabase/schema.sql`, then `supabase/002-portions.sql`, `supabase/003-recipes.sql` and `supabase/004-two-step.sql`, in its SQL Editor.
2. In Authentication, add one user, then turn off new sign-ups.
3. Put the project URL and the publishable key in `docs/config.js`. Never use a secret key.
4. On the iPhone open the site in Safari, tap Share, then Add to Home Screen.

Tests: `test/run.sh` checks the database rules (needs Postgres and Node 24) in a temporary database. With `test/run.sh serve` running, `node test/lock.mjs` checks Face ID and 2-step sign-in, and `node test/update.mjs` (on a copy) checks updates.
