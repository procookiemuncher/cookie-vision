# cookie-vision
(La Révolution)

## Bookmarklet (auto-updating)

Make a new bookmark and paste this as the URL. It pulls the latest `v2/obs.js` from GitHub Pages every time you click it, so whatever is pushed to `main` is what runs (Pages takes ~1 min to update after a push).

If the worker has an `ACCESS_KEY` secret set (Cloudflare dashboard → the worker → Settings → Variables and Secrets, or `npx wrangler secret put ACCESS_KEY`), add it to the script URL in your own bookmark: change `obs.js?t=` to `obs.js?k=YOUR_KEY&t=`. Without the secret the worker stays open to anyone who finds its URL.

```
javascript:(()=>{const s=document.createElement('script');s.src='https://procookiemuncher.github.io/cookie-vision/v2/obs.js?t='+Date.now();document.body.appendChild(s);})()
```

## Shortcuts

| Action | Windows | Mac |
| --- | --- | --- |
| Solve the page (plus any snapshots) | Alt+S | Option+S |
| Snapshot the page for multi-part questions | Alt+P | Option+P |
| Reveal steps / hide the widget | Alt+H | Option+H |
| Next step | Alt+N or Ctrl+N | Option+N or Control+N |
| Previous step | Alt+B | Option+B |
| Show / hide | Alt+V | Option+V |
| Type the answer into the nearest box (FRQ, copies if no box) | Alt+T | Option+T |
| Copy the answer to clipboard (FRQ) | Ctrl+T or Alt+C | Control+T or Option+C |
| Add screenshot to snapshots (when not in a text box) | Ctrl+V | Cmd+V |

## Tests

`cd tests && npm install && npm test` runs the test pages in jsdom against `v2/src.js` with a fake worker. `npm run test:built` runs the same pages against the built `v2/obs.js` (rebuild it first; the build script lives in the untracked `dev/` folder).
