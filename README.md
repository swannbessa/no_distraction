# no_distraction

Instagram and Youtube no distraction alternatives.

Userscripts for iOS Safari. Install the free, open-source **Userscripts** app
from the App Store, enable it in *Settings → Apps → Safari → Extensions*, set the
site permission to **Allow on All Websites**, then add the scripts below.

No Xcode, no code signing, no 7-day re-signing.

## Scripts

| Script | Does |
|---|---|
| [`ig-focus.user.js`](ig-focus.user.js) | Reduces Instagram to messages and account checking. No feed, no explore, no reels tab. Reels only from DMs, stories only from a profile you opened. |
| [`youtube-search-only.user.js`](youtube-search-only.user.js) | Removes every YouTube Shorts and recommendation surface, plus ads. Videos are reachable only through YouTube's own search. |

Each has a companion `.meta.js` so the Userscripts app can check for updates
against this repo.

## YouTube: Search Only

Removes the home feed (replaced with a search box), every Shorts surface
(shelves, lockups, nav entries, channel tabs, search results, notifications,
direct `/shorts/` links), the watch-page related list, the end-of-video
suggestion grid, pause overlays, info cards, mixes and radio auto-playlists,
autoplay to an unchosen next video, the mobile bottom toolbar, and the comment
section on every video.

Keeps working: search and results, playback, player controls, video
descriptions, channel Videos/Playlists tabs, your own playlists, Watch Later,
history, login, and the Subscriptions feed (URL-only now that the bottom
toolbar is hidden).

Configuration is the `CONFIG` block at the top of the file.

### Ads

YouTube ads cannot be blocked by URL — the ad streams from the same
`googlevideo.com` hosts as the video you asked for, which is why DNS blockers
and content blockers do not work on YouTube. This removes the ad *schedule* from
YouTube's own JSON before the player reads it, so there is no break to play.

Expect this part to need occasional maintenance. When ads reappear, add a key
name to `AD_KEYS` — one at a time, testing playback after each, since deleting a
field the player dereferences breaks playback rather than just removing the ad.

Written from published techniques rather than copied from uBlock Origin, which
is GPLv3.

### If nothing happens at all

Change `@inject-into page` to `@inject-into content` at the top of the file.
Page-context injection is subject to the site's Content-Security-Policy, and
YouTube's is strict — `ig-focus.user.js` hit the same problem on Instagram and
moved to content context in v1.1.0.

You lose pre-roll/mid-roll ad blocking and the player-API autoplay call. Shorts
removal, recommendation removal, the home replacement and URL blocking all still
work, since those are DOM-level.

### Known limitations

- **The YouTube app hijacks links.** `youtube.com` claims universal-link
  ownership of `/*`, so a Short tapped in another app can open the native app
  and never reach Safari. Delete the app, or long-press → *Open in Safari*.
- **In-app browsers are unprotected.** Links opened inside Slack, Messages or
  Discord run in `SFSafariViewController`, which runs no extensions at all.
- **YouTube renames elements constantly.** Rules rot. The script finds Shorts by
  URL as well as by element name so it degrades rather than failing outright,
  but selectors need updating occasionally.

### Debugging

There are no devtools in iOS Safari. Connect the iPhone by USB and use
*Mac Safari → Develop → [your iPhone] → the YouTube tab*. Set `debug: true` in
`CONFIG` to outline what would be removed instead of removing it.
