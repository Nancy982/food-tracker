# Food log

A private log of food and drink: name, calories, fiber, protein and time, with a total for each day.

- `docs/` is the app, published with GitHub Pages. It contains no entries.
- `server/` is the database server that runs on your Mac. It needs Node 24 or newer.
- Entries live in `~/Library/Application Support/FoodTracker/data/food.db`, with a copy on each signed-in device.

## Set up

1. Run `./setup.sh` on the Mac and choose a password.
2. Install Tailscale on the Mac and the iPhone, signed in to the same account.
3. On the Mac run `/Applications/Tailscale.app/Contents/MacOS/Tailscale serve --bg 4870`. It prints your Mac's private `https://` address.
4. Publish `docs/` with GitHub Pages: Settings, Pages, Deploy from a branch, `main`, `/docs`.
5. On the iPhone open the GitHub Pages address in Safari, tap Share, then Add to Home Screen. Open it from there and sign in with your Mac's address and your password.

The Mac has to be awake to sync. Entries added while it sleeps wait on the phone until the app is next opened with the Mac reachable.

To change the password, run `./setup.sh` again. That signs out every device.

Tests: `node --test`
