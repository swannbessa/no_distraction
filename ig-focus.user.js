// ==UserScript==
// @name         IG Focus
// @namespace    swann.igfocus
// @version      3.11.0
// @description  Reduce Instagram to messages + account checking. No feed, no explore, no reels tab. Reels only from DMs, stories only from a profile you opened.
// @author       swann
// @match        https://*.instagram.com/*
// @match        https://instagram.com/*
// @run-at       document-start
// @inject-into  content
// @grant        none
// @updateURL   https://raw.githubusercontent.com/swannbessa/no_distraction/main/ig-focus.meta.js
// @downloadURL https://raw.githubusercontent.com/swannbessa/no_distraction/main/ig-focus.user.js
// ==/UserScript==

/*
 * IG Focus — personal use only.
 *
 * DESIGN: default-deny URL router.
 * Instagram's CSS class names are hashed and rotate constantly, and its aria-labels are
 * localized. Both are terrible things to build on. URL grammar, by contrast, is stable:
 * /direct/  /p/<code>/  /reel/<code>/  /reels/  /explore/  /stories/<user>/
 * So routing is the PRIMARY mechanism and cosmetic hiding is only a secondary polish layer.
 * Anything not explicitly allowed redirects to the fallback route.
 *
 * WHY @inject-into content (NOT page):
 * v1.0 used page context so it could patch history.pushState directly. That silently never
 * ran. Instagram's CSP script-src is a nonce + host allowlist with no 'unsafe-inline' and no
 * extension scheme, and page-context injection works by adding a <script> tag — an ordinary
 * page script, subject to that CSP. Instagram blocks it.
 *
 * Content context is injected by the engine, so CSP does not apply. The cost is that we can
 * no longer patch history: a content script has its own window/history wrappers and cannot
 * observe the page's own pushState calls. Route detection therefore relies on
 * popstate + a MutationObserver + a polling safety net (see "Navigation detection").
 *
 * localStorage still works (same origin), and CSP style-src includes 'unsafe-inline', so
 * injecting a <style> element is fine.
 */

(function () {
  'use strict';

  // Loud on purpose: if this line is absent from the console, the script is not running at
  // all and nothing below matters. That distinction was expensive to establish once already.
  console.info('[IG Focus] v3.11.0 loaded — context:',
    typeof unsafeWindow === 'undefined' ? 'content (isolated)' : 'page');

  // ─────────────────────────────────────────────────────────────────────────
  // Settings
  // ─────────────────────────────────────────────────────────────────────────

  const LS_KEY = 'igfocus:settings';
  const SS_GRANT = 'igfocus:grant';

  const DEFAULTS = {
    fallback: '/direct/inbox/',
    hideNotifications: false,  // reachable by default; toggle in the panel to hide
    hideMoreMenu: false,       // keep it — settings/logout live behind it
    hideNotes: true,
    settingsRev: 2,           // the Notes tray (avatars + songs + short notes) atop the inbox
    allowExploreSearch: true,  // the search results page lives under /explore/search/
    username: '',              // learned from the native nav; used for the Profile button
    rewriteReelToPost: false,  // UNVERIFIED: /p/<code>/ may render a reel without the infinite feed. Test before enabling.
    // % — enlarges text INSIDE a conversation only; the inbox stays as is. New key (was
    // textScale, default 100): phones had already saved 100, which would mask the new default.
    chatTextScale: 150,
    inboxTextScale: 100,       // % — extra text-only boost on the inbox (the zoom below already enlarges)
    pageZoom: 100,             // % — optional extra scale for every page; 100 = same size as the app (when Safari is at 100%)
  };

  function loadSettings() {
    try {
      const raw = localStorage.getItem(LS_KEY);
      if (!raw) return { ...DEFAULTS };
      const saved = JSON.parse(raw);
      /*
       * Rev 2: the 300% chat text / 180% page scale of v3.6-3.9 were tuned while Safari was
       * zoomed out to ~50% on instagram.com. At Safari 100% they are twice too big, so reset
       * the sizes once to the new defaults (everything else the user set is kept).
       */
      if ((saved.settingsRev || 0) < 2) {
        delete saved.chatTextScale;
        delete saved.pageZoom;
        delete saved.inboxTextScale;
        saved.settingsRev = 2;
        try { localStorage.setItem(LS_KEY, JSON.stringify({ ...DEFAULTS, ...saved })); } catch (_) {}
      }
      return { ...DEFAULTS, ...saved };
    } catch (_) {
      return { ...DEFAULTS };
    }
  }

  function saveSettings(s) {
    try { localStorage.setItem(LS_KEY, JSON.stringify(s)); } catch (_) {}
  }

  let settings = loadSettings();

  // ─────────────────────────────────────────────────────────────────────────
  // URL classification
  // ─────────────────────────────────────────────────────────────────────────

  /*
   * CRITICAL: a naive profile pattern like /^\/[A-Za-z0-9._]+\/?$/ also matches "/reels/"
   * and "/explore/" — they are single-segment paths too. Reserved words MUST be checked
   * before falling through to the profile rule, or the blocklist silently does nothing.
   */
  const RESERVED = new Set([
    'p', 'reel', 'reels', 'explore', 'direct', 'stories', 'accounts', 'about', 'developer',
    'legal', 'privacy', 'terms', 'api', 'graphql', 'ajax', 'challenge', 'oauth', 'session',
    'emails', 'push', 'web', 'your_activity', 'archive', 'settings', 'saved', 'notifications',
    'create',   // NOT a real route: /create/ resolves to the PROFILE of a user named "create"

    'tv', 'igtv', 's', 'sharer', 'help', 'press', 'blog', 'business', 'creators', 'security',
    'directory', 'topics', 'locations', 'nametag', 'lite', 'download', 'qr', 'invites',
    'hashtag', 'explore_locations', 'igtv_series', 'reels_audio', 'ads', 'imgur',
  ]);

  const AUTH_HEADS = new Set([
    'accounts', 'challenge', 'auth_platform', 'two_factor', 'oauth', 'session', 'consent',
  ]);

  /*
   * LOGGED OUT => DO NOTHING. Every blocked route redirects to the inbox, and a logged-out
   * inbox redirects to the login page, so any route Instagram's login flow touches that is
   * not on the allowlist turns into a loop you cannot leave. Logged out there is no feed to
   * protect anyway. ds_user_id is Instagram's JS-readable login cookie (sessionid itself is
   * HttpOnly). A password field on screen also counts: never reload a page mid-typing.
   */
  function loggedIn() {
    try { return /(?:^|;\s*)ds_user_id=\d/.test(document.cookie || ''); } catch (_) { return true; }
  }

  function authInProgress() {
    if (!loggedIn()) return true;
    try { return !!document.querySelector('input[type="password"]'); } catch (_) { return false; }
  }

  const USERNAME_RE = /^[A-Za-z0-9._]{1,30}$/;
  const SHORTCODE_RE = /^[A-Za-z0-9_-]{5,32}$/;

  function segments(pathname) {
    return pathname.split('/').filter(Boolean);
  }

  /**
   * Classify a pathname.
   * @returns {{verdict:'allow'|'deny'|'reel'|'story', code?:string, user?:string, why:string}}
   */
  function classify(pathname) {
    const seg = segments(pathname);

    // Home feed. Allowed ONLY inside the compose window, with its content stripped.
    if (seg.length === 0) {
      return composeActive()
        ? { verdict: 'allow', why: 'compose mode (feed stripped)' }
        : { verdict: 'deny', why: 'home feed' };
    }

    const head = seg[0];

    // Messages — always allowed. This is the whole point of the tool.
    if (head === 'direct') return { verdict: 'allow', why: 'direct messages' };

    // Login/logout/2FA must keep working or you can get locked out. Instagram's login is
    // spread over several prefixes — security checks live under /challenge/ and email/SMS
    // code entry under /auth_platform/ — and denying any of them bounced the user to the
    // inbox, which bounced them to /accounts/login/ again: an endless login loop.
    if (AUTH_HEADS.has(head)) return { verdict: 'allow', why: 'login / account' };

    // Notifications — reachable on request. Distraction-y, so the nav entry is toggleable,
    // but the ROUTE is always allowed so the toggle can never strand you.
    if (head === 'notifications') return { verdict: 'allow', why: 'notifications' };

    // The composer's own routes, permitted only inside the compose window.
    if (head === 'create') {
      return composeActive()
        ? { verdict: 'allow', why: 'story composer' }
        : { verdict: 'deny', why: 'create (not composing)' };
    }

    /*
     * /explore/ is ALLOWED, which looks wrong but isn't. On mobile the search button is the
     * Explore anchor (verified in Instagram's bundle), so search is unreachable if this route
     * is blocked. The discovery grid is stripped cosmetically instead — see the CSS scoped to
     * html[data-igfocus="search"] — leaving the search field and account results.
     */
    if (head === 'explore') {
      if (settings.allowExploreSearch) return { verdict: 'allow', why: 'search (grid stripped)' };
      return { verdict: 'deny', why: 'explore disabled in settings' };
    }

    /*
     * Plural /reels/. Two distinct things share this prefix:
     *   /reels/            -> the Reels TAB (endless feed). Always denied.
     *   /reels/<code>/     -> the CLIPS IMMERSIVE player for one specific reel, verified in
     *                         Instagram's PolarisLinkBuilder as buildClipsImmersiveMediaLink.
     *                         A reel shared in a DM may open here, so it is GATED rather than
     *                         denied — otherwise a friend's reel would be unwatchable. It is
     *                         the infinite-scroll surface, so the snap killer matters most here.
     */
    if (head === 'reels') {
      const code = seg[1];
      if (code && SHORTCODE_RE.test(code)) return { verdict: 'reel', code, why: 'immersive reel' };
      return { verdict: 'deny', why: 'reels tab' };
    }

    // A single reel. Gated: allowed only when arriving from a DM.
    if (head === 'reel') {
      const code = seg[1];
      if (code && SHORTCODE_RE.test(code)) return { verdict: 'reel', code, why: 'single reel' };
      return { verdict: 'deny', why: 'malformed reel url' };
    }

    // A single post — photos, carousels, and regular video posts. Always allowed.
    if (head === 'p') return { verdict: 'allow', why: 'single post' };

    // Stories. Gated by origin — EXCEPT your own, which is always allowed: checking what you
    // posted is not the doomscrolling this tool exists to prevent.
    if (head === 'stories') {
      const own = (settings.username || '').toLowerCase();
      if (own && (seg[1] || '').toLowerCase() === own) {
        return { verdict: 'allow', why: 'your own story' };
      }
    }
    if (head === 'stories') {
      const user = seg[1];
      if (user && USERNAME_RE.test(user)) return { verdict: 'story', user: user.toLowerCase(), why: 'story' };
      return { verdict: 'deny', why: 'story tray / malformed story url' };
    }

    // Profiles and their sub-tabs.
    if (!RESERVED.has(head.toLowerCase()) && USERNAME_RE.test(head)) {
      const tab = seg[1];
      if (!tab) return { verdict: 'allow', why: 'profile' };
      if (tab === 'reels') return { verdict: 'deny', why: 'profile reels tab' };
      if (tab === 'tagged' || tab === 'saved' || tab === 'feed') {
        return { verdict: 'allow', why: 'profile tab' };
      }
      return { verdict: 'deny', why: 'unknown profile subpath' };
    }

    return { verdict: 'deny', why: 'not on allowlist' };
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Gating state — survives reloads via sessionStorage
  // ─────────────────────────────────────────────────────────────────────────

  let grant = { reelCode: null, storyUser: null, storyOrigin: null, lastPath: null,
                composeUntil: 0 };

  try {
    const raw = sessionStorage.getItem(SS_GRANT);
    if (raw) grant = { ...grant, ...JSON.parse(raw) };
  } catch (_) {}

  /*
   * COMPOSE MODE.
   *
   * Instagram's "+" create button lives only in the HOME-FEED header — the inbox header has
   * just your username and the compose-message icon, and that is why the create control could
   * never be found from the inbox. The + is on the one page this tool exists to block.
   *
   * So borrow the fix that rescued search: allow the route, strip the content. For a short
   * window after you tap the toolbar +, "/" is permitted but every feed post, story tray and
   * suggestion rail is hidden, leaving the header — and its + — and nothing to scroll.
   * The window is short and one-shot so it cannot become a back door to the feed.
   */
  const COMPOSE_WINDOW_MS = 45000;

  /*
   * Routes the composer flow itself uses. /create/story/ is REAL — logged out it 302s to
   * /accounts/login/?next=%2Fcreate%2Fstory%2F, the same signature /direct/inbox/ gives.
   * /create/select/ is NOT: it returns 200 and renders the profile of a user named @create.
   * After being burned by the latter I denied all of /create/, which also banned the real
   * route — so the moment Instagram's flow navigated there, the router evicted the composer.
   */
  function isComposerPath(pathname) {
    const seg = segments(pathname);
    return seg.length === 0 || seg[0] === 'create';
  }

  function composeActive() {
    if (grant.composeUntil && Date.now() < grant.composeUntil) return true;
    /*
     * Timer-independent hold: while a composer modal is open on "/", stay in compose mode no
     * matter what the clock says. The iOS photo picker backgrounds Safari and Safari throttles
     * timers while backgrounded, so a fixed window can and did expire mid-selection — the user
     * returned with a photo chosen and was immediately redirected away.
     */
    try {
      if (isComposerPath(normalize(location.pathname)) &&
          document.querySelector('div[role="dialog"], input[type="file"]')) return true;
    } catch (_) {}
    return false;
  }

  function enterCompose() {
    grant.composeUntil = Date.now() + COMPOSE_WINDOW_MS;
    persistGrant();
  }

  function exitCompose() {
    if (!grant.composeUntil) return;
    grant.composeUntil = 0;
    persistGrant();
  }

  function persistGrant() {
    try { sessionStorage.setItem(SS_GRANT, JSON.stringify(grant)); } catch (_) {}
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Router
  // ─────────────────────────────────────────────────────────────────────────

  let lastHandled = null;

  function normalize(pathname) {
    if (!pathname.endsWith('/')) pathname += '/';
    return pathname;
  }

  function redirect(to, why) {
    const target = normalize(to);
    // Loop guard: never redirect to where we already are.
    if (normalize(location.pathname) === target) return;
    console.info('[IG Focus] blocked (' + why + ') → ' + target);
    // replace(), not assign(): keeps the blocked URL out of history so Back doesn't bounce.
    location.replace(target);
  }

  function safeFallback() {
    // A user-edited fallback that is itself denied would loop forever.
    const f = normalize(settings.fallback || DEFAULTS.fallback);
    const c = classify(f);
    return c.verdict === 'allow' ? f : DEFAULTS.fallback;
  }

  function enforce() {
    const path = normalize(location.pathname);
    const c = classify(path);
    const prev = grant.lastPath;

    if (authInProgress()) {   // logged out or signing in: never redirect (see loggedIn())
      markRoute(path, c);
      return;
    }

    /*
     * SEARCH. Bare /explore/ is the "For You" discovery feed: with its grid stripped it is an
     * endless spinner and no search field. /explore/search/ is Instagram's search-only page
     * (real route: logged out it 302s to login like the inbox). Send every /explore/ there.
     * Loop guard: if Instagram bounces us back to /explore/ right away, stop and stay.
     */
    if (c.verdict === 'allow' && path === '/explore/') {
      let last = 0;
      try { last = Number(sessionStorage.getItem('igfocus:searchHop') || 0); } catch (_) {}
      if (Date.now() - last > 5000) {
        try { sessionStorage.setItem('igfocus:searchHop', String(Date.now())); } catch (_) {}
        redirect('/explore/search/', 'explore feed → search page');
        return;
      }
    }

    if (c.verdict === 'allow') {
      grant.lastPath = path;
      persistGrant();
      markRoute(path, c);
      // Containment is DOM-driven (reelSweep) and releases itself when no reel is on screen.
      return;
    }

    if (c.verdict === 'reel') {
      // Allowed only if we came from a DM, or if this is the reel we already granted
      // (so reloading / rotating the phone doesn't kick you out mid-video).
      const fromDM = prev && prev.startsWith('/direct/');
      if (fromDM || grant.reelCode === c.code) {
        if (settings.rewriteReelToPost) {
          // UNVERIFIED — /p/<code>/ may show the reel as a plain permalink with no infinite
          // feed attached, which would make the scroll lock unnecessary. Off by default.
          redirect('/p/' + c.code + '/', 'reel→post rewrite');
          return;
        }
        grant.reelCode = c.code;
        grant.lastPath = path;
        persistGrant();
        markRoute(path, c);
        reelAnchor = c.code;   // pin the anchor so any advance is detectable
        reelSweep();
        return;
      }
      redirect(safeFallback(), 'reel not opened from a DM');
      return;
    }

    if (c.verdict === 'story') {
      /*
       * Openable from two places, both deliberate acts: that user's own profile, or the
       * messages area (Instagram shows story rings above the inbox). Everything else —
       * crucially the auto-advance to the NEXT person's story — is refused.
       */
      const prevPath = prev ? normalize(prev) : '';
      const fromTheirProfile = prevPath === '/' + c.user + '/';
      const fromMessages = prevPath.startsWith('/direct/');
      const sameSession = grant.storyUser === c.user;

      if (fromTheirProfile || fromMessages || sameSession) {
        if (!sameSession) {
          grant.storyUser = c.user;
          // Remember where this started so the end of the story returns there rather than
          // dumping you at the generic landing route.
          grant.storyOrigin = prevPath || safeFallback();
        }
        grant.lastPath = path;
        persistGrant();
        markRoute(path, c);
        return;
      }

      // A different user's story => Instagram advanced on its own. Go back to the origin.
      const back = grant.storyOrigin || safeFallback();
      grant.storyUser = null;
      grant.storyOrigin = null;
      persistGrant();
      redirect(back, 'story auto-advance blocked');
      return;
    }

    // Leaving a granted surface clears the grant.
    grant.reelCode = null;
    grant.storyUser = null;
    persistGrant();
    redirect(safeFallback(), c.why);
  }

  function onRouteChange() {
    const key = location.pathname + location.search;
    if (key === lastHandled) return; // de-dupe: several signals fire for one navigation
    lastHandled = key;
    if (reelAnchorGuard()) return;   // an advance was undone; enforce() would fight the redirect
    enforce();
    scheduleCosmetics();
    updateDebug();
  }

  /*
   * On-screen diagnostics. iOS has no console without tethering to a Mac and enabling Web
   * Inspector, which is a lot of setup just to answer "which version am I even running".
   * This puts the answer in the settings panel.
   */
  const VERSION = '3.11.0';
  let dbgEl = null;

  /*
   * "Post a story" depends on finding Instagram's own create control by accessible name, and
   * it is not being found. Rather than guess at more names, list the short aria-labels that
   * actually exist on the page so the real one can be read straight off the phone.
   */
  /*
   * List the controls in the TOP strip of the viewport, by accessible name or svg <title>, and
   * flag any that our own CSS has hidden. This is aimed squarely at the "+" create button:
   * either it is up there under a name I have not guessed, or it is not rendered on this page,
   * or we are hiding it ourselves — and those need different fixes.
   */
  function topControls() {
    try {
      const vh = window.innerHeight || 0;
      const out = [];
      const seen = new Set();
      const sel = 'a, button, [role="button"], [role="link"], div[tabindex], svg';
      for (const el of document.querySelectorAll(sel)) {
        let r;
        try { r = el.getBoundingClientRect(); } catch (_) { continue; }
        if (r.top > vh * 0.18) continue;                       // top strip only
        const svgTitle = el.tagName.toLowerCase() === 'svg'
          ? (el.querySelector('title')?.textContent || '').trim() : '';
        const name = (el.getAttribute('aria-label') || '').trim() || svgTitle;
        if (!name || name.length > 28 || seen.has(name)) continue;
        seen.add(name);
        const hidden = r.width === 0 || r.height === 0;
        out.push(name + (hidden ? '[HIDDEN]' : ''));
        if (out.length >= 14) break;
      }
      return out.length ? out.join(', ') : '(no named controls up top)';
    } catch (e) { return '(error)'; }
  }

  function sampleActionLabels() {
    try {
      const seen = new Set();
      for (const el of document.querySelectorAll('[aria-label]')) {
        const n = (el.getAttribute('aria-label') || '').trim();
        if (n && n.length <= 24 && n.split(/\s+/).length <= 3) seen.add(n);
        if (seen.size >= 24) break;
      }
      return seen.size ? Array.from(seen).join(', ') : '(none found)';
    } catch (e) { return '(error)'; }
  }

  function updateDebug() {
    if (!dbgEl) return;
    // contained/backHidden are declared further down; a call during module evaluation
    // would hit the temporal dead zone and throw, killing the script. Diagnostics must never
    // be able to break the thing they diagnose.
    try {
      const path = normalize(location.pathname);
      let c;
      try { c = classify(path); } catch (e) { c = { verdict: 'ERROR', why: String(e) }; }
      dbgEl.textContent =
        'v' + VERSION + '  ctx: ' + (typeof unsafeWindow === 'undefined' ? 'content' : 'page') + '\n' +
        'path: ' + path + '\n' +
        'verdict: ' + c.verdict + '  (' + c.why + ')\n' +
        'prev: ' + (grant.lastPath || '—') + '\n' +
        'reel grant: ' + (grant.reelCode || '—') + '  story: ' + (grant.storyUser || '—') + '\n' +
        'collapsed: ' + contained + '  anchor: ' + (reelAnchor || '—') +
        '  backHidden: ' + backHidden +
        '  nav: ' + (document.querySelector('[data-igfocus-nav="1"]') ? 'tagged' : 'NOT FOUND') + '\n' +
        'injected: ' + document.querySelectorAll('[data-igf-item]').length + '/2' +
        '  bar: ' + (document.getElementById('igfocus-bar') ? 'shown' : 'hidden') +
        '  user: ' + (settings.username || 'unknown') + '\n' +
        'labels: ' + sampleActionLabels() + '\n' +
        'top: ' + topControls() + '\n' +
        'last story try: ' + (sessionStorage.getItem('igfocus:storyDiag') || '—') + '\n' +
        'create: ' + (findCreateControl() ? 'found' : 'NOT FOUND') +
        '  compose: ' + (composeActive() ? 'ON' : 'off') +
        '  navTagged: ' + document.querySelectorAll('[data-igfocus-nav]').length + '\n' +
        'safari zoom: ~' + Math.round(safariZoomRatio() * 100) + '%  (innerWidth ' +
        window.innerWidth + ', screen ' + Math.min(screen.width, screen.height) + ')\n' +
        'logged in: ' + (loggedIn() ? 'yes' : 'NO (router paused)') +
        '  text: ' + (settings.chatTextScale || 100) + '%' +
        '  notes hidden: ' + notesHidden +
        '  page zoom: ' + (settings.pageZoom || 100) + '%' +
        (document.documentElement.hasAttribute('data-igfocus-zoom') ? ' (on)' : ' (off here)') + '\n' +
        'reel: ' + (reelDiag || 'no scroller seen') +
        '  videos: ' + document.querySelectorAll('video').length;
    } catch (e) {
      dbgEl.textContent = 'v' + VERSION + '\ndebug unavailable: ' + e;
    }
  }

  // Tag <html> with the current route type so CSS can scope itself without JS re-querying.
  function markRoute(path, c) {
    const seg = segments(path);
    let kind = 'other';
    // Only the STRIPPED FEED gets kind="compose". The real composer at /create/story/ must not
    // be stripped — the CSS that blanks the feed would blank the editor along with it.
    if (seg.length === 0 && composeActive()) kind = 'compose';
    else if (seg[0] === 'create') kind = 'composer';
    else if (c.verdict === 'reel') kind = 'reel';
    else if (c.verdict === 'story') kind = 'story';
    else if (seg[0] === 'direct') kind = 'direct';
    else if (seg[0] === 'p') kind = 'post';
    else if (seg[0] === 'explore') kind = 'search';
    else if (seg.length >= 1 && !RESERVED.has(seg[0].toLowerCase())) kind = 'profile';
    try {
      document.documentElement.setAttribute('data-igfocus', kind);
      // Separate flag for "inside a conversation" — the chat text size keys on it.
      if (seg[0] === 'direct' && seg[1] === 't') {
        document.documentElement.setAttribute('data-igfocus-thread', '1');
      } else {
        document.documentElement.removeAttribute('data-igfocus-thread');
      }
      const inThread = seg[0] === 'direct' && seg[1] === 't';
      const fullScreen = kind === 'reel' || kind === 'story' || kind === 'composer' || kind === 'compose';
      if (!inThread && !fullScreen) {
        document.documentElement.setAttribute('data-igfocus-zoom', '1');
      } else {
        document.documentElement.removeAttribute('data-igfocus-zoom');
      }
      if (INBOX_ROOT_RE.test(path)) {
        document.documentElement.setAttribute('data-igfocus-inbox', '1');
      } else {
        document.documentElement.removeAttribute('data-igfocus-inbox');
      }
    } catch (_) {}
  }

  // ── Navigation detection ──
  //
  // We are in an isolated world, so patching history here would NOT see the page's own
  // pushState calls — that approach is a well-known trap and is deliberately not used.
  // Three real signals instead, each independently sufficient:

  // (a) Back/forward and hash changes. These DO cross the world boundary.
  window.addEventListener('popstate', onRouteChange);
  window.addEventListener('hashchange', onRouteChange);

  // (b) Click capture. Instagram navigates via <a> elements; catching the click gives us the
  //     destination BEFORE the SPA routes to it, which is the closest we get to synchronous
  //     blocking without page-context access.
  document.addEventListener('click', (e) => {
    const a = e.target && e.target.closest && e.target.closest('a[href]');
    if (!a) return;
    let dest;
    try { dest = new URL(a.href, location.origin); } catch (_) { return; }
    if (dest.origin !== location.origin) return;
    if (authInProgress()) return;

    const c = classify(normalize(dest.pathname));
    const blocked =
      c.verdict === 'deny' ||
      (c.verdict === 'reel' && !location.pathname.startsWith('/direct/') && grant.reelCode !== c.code) ||
      (c.verdict === 'story' && normalize(location.pathname) !== '/' + c.user + '/');

    if (blocked) {
      e.preventDefault();
      e.stopPropagation();
      console.info('[IG Focus] click blocked → ' + dest.pathname + ' (' + c.why + ')');
    } else {
      // Let it through, but re-check immediately after the SPA settles.
      queueMicrotask(onRouteChange);
    }
  }, true);

  // (c) Polling safety net. Catches programmatic navigations that produce no click and no
  //     popstate. 400ms rather than something tighter because Safari throttles timers and
  //     this runs on a phone; the MutationObserver below covers the responsiveness gap by
  //     re-checking the URL whenever Instagram actually renders something.
  setInterval(onRouteChange, 400);

  // ─────────────────────────────────────────────────────────────────────────
  // Reel containment
  //
  // Rewritten after four failed attempts. What the previous versions got wrong:
  //
  // 1. SELF-POISONING DETECTOR. Detection read scroll-snap-type and overflow-y via
  //    getComputedStyle, then the "fix" wrote scroll-snap-type:none and overflow-y:hidden onto
  //    the very element it had matched. On the next sweep that element matched NEITHER test, so
  //    the lock released. That is exactly "2-3 swipes blocked, then free", and widening the test
  //    in v2.2.0 only poisoned more elements faster — hence the regression.
  //
  // 2. overflow-y:hidden DOES NOT STOP PROGRAMMATIC SCROLLING. A hidden box is still a scroll
  //    container; only user panning is suppressed. Instagram advances with
  //    scrollContainer.scrollTop += delta, which succeeds regardless.
  //
  // 3. touchmove + preventDefault CANNOT WORK ON iOS. While a scroll is in motion, including
  //    inertial deceleration, WebKit delivers no touch events to JS at all (WebKit bug 191218).
  //    There is no event to cancel, and a gesture already begun may not be cancelled anyway.
  //
  // What replaces them, in order of who does the real work:
  //
  //   A. COLLAPSE — display:none every slide except the one you arrived on. This removes the
  //      scroll RANGE instead of fighting whoever uses it: scrollHeight === clientHeight, so
  //      even scrollTop += delta clamps to zero. No pin, no listener, no race to lose.
  //   B. touch-action:none on the scroller AND its descendants. Declarative, evaluated by the
  //      UI process at touch-BEGIN before a gesture exists, and it suppresses momentum. Must sit
  //      on the scroller itself — on an ancestor it is discarded at the first scroll container.
  //      It is never read back by detection, so re-applying it every sweep is safe.
  //   C. ANCHOR-SHORTCODE GUARD — if the URL's media shortcode changes, undo it. Advancing
  //      mutates the shortcode, so this catches whatever A and B miss.
  //
  // C is also why gating looked inert: a reel opened from a DM lands on /p/<shortcode>/, which
  // classify() allows unconditionally so that photos and carousels keep working.
  // ─────────────────────────────────────────────────────────────────────────

  let reelDiag = '';
  let contained = 0;        // slides collapsed on the last sweep
  let reelAnchor = null;    // the shortcode we are permitted to sit on

  // Media shortcode for any surface a reel can appear on.
  function mediaCode(pathname) {
    const seg = segments(pathname);
    const head = seg[0];
    if (head === 'p' || head === 'reel') {
      return SHORTCODE_RE.test(seg[1] || '') ? seg[1] : null;
    }
    if (head === 'reels') {
      if (seg[1] === 'audio') return null;   // audio-keyed feed, never an anchor
      return SHORTCODE_RE.test(seg[1] || '') ? seg[1] : null;
    }
    return null;
  }

  /*
   * Find the reel scroller WITHOUT reading any property we later overwrite — that is the bug
   * that made every previous version release itself on the second sweep.
   */
  function findReelScroller() {
    const vh = window.innerHeight || 0;
    for (const v of document.querySelectorAll('video')) {
      let r;
      try { r = v.getBoundingClientRect(); } catch (_) { continue; }
      if (vh === 0 || r.height < vh * 0.6) continue;   // an inline DM video, not a reel

      let el = v.parentElement;
      for (let i = 0; i < 14 && el && el !== document.body; i++) {
        if (el.scrollHeight > el.clientHeight + 50 && el.clientHeight > vh * 0.5) return el;
        el = el.parentElement;
      }
      const main = document.querySelector('main[role="main"]');
      if (main && main.scrollHeight > main.clientHeight + 50) return main;
    }
    return null;
  }

  // Which direct child is on screen. getBoundingClientRect, not offsetTop — offsetTop is
  // measured from offsetParent, which is not the scroller unless it happens to be positioned.
  function currentSlide(scroller) {
    let top;
    try { top = scroller.getBoundingClientRect().top; } catch (_) { return null; }
    let best = null, bestD = Infinity;
    for (const child of scroller.children) {
      let r;
      try { r = child.getBoundingClientRect(); } catch (_) { continue; }
      const d = Math.abs(r.top - top);
      if (d < bestD) { bestD = d; best = child; }
    }
    return best;
  }

  function killPan(scroller) {
    scroller.style.setProperty('touch-action', 'none', 'important');
    // NOT inherited: every descendant needs it explicitly or panning resumes over them.
    scroller.querySelectorAll('*').forEach((n) => {
      if (n.style) n.style.setProperty('touch-action', 'none', 'important');
    });
  }

  function releaseReel() {
    contained = 0;
    reelAnchor = null;
    document.querySelectorAll('[data-igf-collapsed]').forEach((el) => {
      delete el.dataset.igfCollapsed;
      el.style.removeProperty('display');
    });
    document.querySelectorAll('[data-igf-contained]').forEach((el) => {
      delete el.dataset.igfContained;
      el.style.removeProperty('touch-action');
      el.querySelectorAll('*').forEach((n) => n.style && n.style.removeProperty('touch-action'));
    });
  }

  function containReel() {
    const scroller = findReelScroller();
    if (!scroller) { reelDiag = 'no scroller'; return false; }

    scroller.dataset.igfContained = '1';
    killPan(scroller);

    const anchor = currentSlide(scroller);
    let n = 0;
    // Guard: if the virtualiser has unmounted the anchor, collapsing would blank everything.
    if (anchor && scroller.children.length > 1) {
      for (const slide of scroller.children) {
        if (slide === anchor) {
          if (slide.dataset.igfCollapsed) {
            delete slide.dataset.igfCollapsed;
            slide.style.removeProperty('display');
          }
          continue;
        }
        slide.dataset.igfCollapsed = '1';
        slide.style.setProperty('display', 'none', 'important');
        slide.querySelectorAll('video').forEach((v) => { try { v.pause(); } catch (_) {} });
        n++;
      }
    }
    contained = n;
    reelDiag = scroller.clientHeight + 'px, ' + scroller.children.length +
               ' slides, ' + n + ' collapsed';
    return true;
  }

  /*
   * Is a reel feed on screen? Keyed on a full-screen <video> — true of every reel surface,
   * false of a DM thread, a profile grid and a photo post.
   */
  function reelSurfacePresent() {
    const vh = window.innerHeight || 0;
    if (!vh) return false;
    for (const v of document.querySelectorAll('video')) {
      try {
        const r = v.getBoundingClientRect();
        if (r.height >= vh * 0.6 && r.width > 0) return true;
      } catch (_) {}
    }
    return false;
  }

  /*
   * Once the stripped feed has rendered, click its + so the Post/Story menu is already open.
   * Polls briefly because the header mounts after first paint. One-shot: the flag is cleared
   * whichever way it resolves, so this can never loop.
   */
  let composeArmed = false;
  let composerSeenAt = 0;

  /*
   * Runs every sweep. Refreshes the window while the composer is open, and once it has been
   * open and then closed, drops out of compose mode — which lets the router take you back to
   * the inbox on its own, so posting a story ends where you started.
   */
  function composeKeepAlive() {
    if (!composeActive()) { composerSeenAt = 0; return; }

    if (!isComposerPath(normalize(location.pathname))) {
      exitCompose();               // left the composer flow: the window must not linger
      composeArmed = false;
      composerSeenAt = 0;
      return;
    }

    // Inside the flow (including /create/story/), keep the window rolling.
    grant.composeUntil = Date.now() + COMPOSE_WINDOW_MS;
    persistGrant();

    const busy = !!document.querySelector('div[role="dialog"], input[type="file"]');
    if (busy) {
      composerSeenAt = Date.now();
      grant.composeUntil = Date.now() + COMPOSE_WINDOW_MS;   // rolling refresh
      persistGrant();
      return;
    }
    // Composer was open and is now gone: done, hand back to the router.
    if (composerSeenAt && Date.now() - composerSeenAt > 3000) {
      exitCompose();
      composeArmed = false;
      composerSeenAt = 0;
    }
  }

  function armComposeClick() {
    if (composeArmed || !composeActive()) return;
    if (segments(normalize(location.pathname)).length !== 0) return;  // fallback path only
    composeArmed = true;

    let tries = 0;
    const tick = () => {
      if (!composeActive()) return;
      if (openCreateMenu()) {
        try {
          sessionStorage.setItem('igfocus:storyDiag', new Date().toLocaleTimeString() +
            ' clicked: ' + (findCreateControl()?.getAttribute('aria-label') || 'svg title match'));
        } catch (_) {}
        toast('Choose "Story"');
        // Deliberately do NOT exitCompose() here. The composer is a modal rendered ON "/", so
        // closing the window mid-flow makes the router redirect to the inbox and take the
        // composer with it — which is exactly what happened after picking a photo.
        return;
      }
      if (++tries > 40) {       // ~8s
        // Record what WAS up there, so the IF panel can show it after the redirect.
        try {
          sessionStorage.setItem('igfocus:storyDiag',
            new Date().toLocaleTimeString() + ' no create button. top: ' + topControls());
        } catch (_) {}
        toast('Instagram did not show its + here — open the IF panel and screenshot it');
        exitCompose();
        return;
      }
      setTimeout(tick, 200);
    };
    setTimeout(tick, 400);
  }

  function reelSweep() {
    if (!reelSurfacePresent()) {
      if (contained || reelAnchor) releaseReel();
      reelDiag = '';
      return;
    }
    if (!reelAnchor) reelAnchor = mediaCode(normalize(location.pathname));
    containReel();
  }

  /*
   * Last line of defence: if the shortcode changed while a reel feed is on screen, Instagram
   * advanced despite A and B. Undo it.
   */
  function reelAnchorGuard() {
    if (!reelSurfacePresent()) return false;
    const code = mediaCode(normalize(location.pathname));
    if (!code) return false;
    if (!reelAnchor) { reelAnchor = code; return false; }
    if (code === reelAnchor) return false;
    console.info('[IG Focus] reel advance blocked: ' + reelAnchor + ' -> ' + code);
    releaseReel();
    redirect(safeFallback(), 'reel auto-advance');
    return true;
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Cosmetics
  // ─────────────────────────────────────────────────────────────────────────

  /*
   * Everything here is anchored on href or role — never on hashed class names.
   * Items with no href (Search, Notifications, Create are buttons that open overlays) can
   * only be matched by aria-label, which is localized; those rules list EN and FR and are
   * strictly best-effort. The router does the real work regardless.
   */
  const CSS = `
/* Reels entry in the nav — the thing that must be TOTALLY hidden. Both the desktop
   sidebar and the mobile bottom tab bar use a[href="/reels/"]. */
a[href="/reels/"] { display: none !important; }
li:has(> a[href="/reels/"]),
li:has(> div > a[href="/reels/"]),
div[role="tablist"] > div:has(> a[href="/reels/"]) { display: none !important; }

/* Home entry. */
nav a[href="/"], div[role="tablist"] a[href="/"] { display: none !important; }

/* DO NOT hide a[href="/explore/"].
   Verified from Instagram's own bundle (PolarisExploreNavItem / PolarisSearchNavItem):
   the desktop Search item has NO href at all, and on MOBILE the Search slot IS the Explore
   anchor — it keeps the Explore label and compass icon but is the only way into search.
   Hiding this selector deletes the search button on a phone. The route is allowed instead,
   and the explore GRID is stripped below, which leaves the search field intact. */

/* Explore/search page: remove the discovery grid, keep the search field and people results.
   Tiles are media permalinks; account results are /<username>/ links and stay visible. */
html[data-igfocus="search"] main a[href*="/p/"],
html[data-igfocus="search"] main a[href*="/reel/"],
html[data-igfocus="search"] main a[href*="/reels/"] { display: none !important; }

/* Hiding a flex child leaves a hole in the bottom bar. Re-flow so the remaining items space
   themselves evenly and the bar looks native rather than gap-toothed. */
@media (max-width: 768px) {
  [data-igfocus-nav="1"] { display: flex !important; justify-content: space-evenly !important; }
}

/* EVERY link to the home feed, anywhere. The feed is blocked, so all of these are dead
   controls: the Home nav item, the Instagram wordmark in the header, and — the reason this
   rule exists — the back arrow in the top-left, which is an anchor to "/" in the DM header.
   Locale-proof and structure-proof, unlike matching an aria-label. */
a[href="/"] { display: none !important; }

/* Back arrow when it is a button rather than a link. aria-label IS locale-bound (verified:
   "Back"/"Retour" are not among Instagram's locale-stable strings), so this is best-effort and
   is backed up by the JS accessible-name sweep in hideBackControls(). */
svg[aria-label="Back"], svg[aria-label="Retour"],
[aria-label="Back"], [aria-label="Retour"],
button:has(svg[aria-label="Back"]), button:has(svg[aria-label="Retour"]),
div[role="button"]:has(svg[aria-label="Back"]),
div[role="button"]:has(svg[aria-label="Retour"]),
a:has(svg[aria-label="Back"]), a:has(svg[aria-label="Retour"]) { display: none !important; }

/* Reel tiles inside a profile grid. Scoped to profile pages via the data attribute so this
   never touches a reel a friend sent you inside a DM thread. Post tiles (/p/) are untouched,
   which is what keeps photo, carousel AND regular video posts visible. */
html[data-igfocus="profile"] main a[href*="/reel/"] { display: none !important; }

/* Reels tab on a profile's tab bar. */
a[href$="/reels/"]:not([href="/reels/"]) { display: none !important; }

/* Next/previous controls on a reel, so a granted reel is a dead end. */
html[data-igfocus="reel"] button[aria-label="Next"],
html[data-igfocus="reel"] button[aria-label="Suivant"],
html[data-igfocus="reel"] button[aria-label="Go back"],
html[data-igfocus="reel"] button[aria-label="Précédent"] { display: none !important; }

/* Our bar replaces Instagram's entirely, so hide theirs and keep content clear of ours. */
html[data-igfocus-bar="1"] [data-igfocus-nav="1"] { display: none !important; }
html[data-igfocus-bar="1"] body { padding-bottom: calc(90px + env(safe-area-inset-bottom)) !important; }

/* COMPOSE MODE: keep the header (which holds the + create button) and hide everything else.
   Posts are <article> elements; the stories tray and suggestion rails live in main/section. */
html[data-igfocus="compose"] main article,
html[data-igfocus="compose"] main [role="feed"] { display: none !important; }

/* Other people's stories in the tray go; yours stays (the rule for it is built in JS, where
   the username is known). Without this the tray would be a row of other people's faces —
   precisely the pull we are removing. */
html[data-igfocus="compose"] main a[href^="/stories/"] { display: none !important; }
html[data-igfocus="compose"] main { min-height: 0 !important; }
/* The composer is a dialog — it must survive the stripping above. */
html[data-igfocus="compose"] div[role="dialog"],
html[data-igfocus="compose"] div[role="dialog"] * { display: revert !important; }

/* Mobile web nags to install the native app. */
div[role="dialog"]:has(a[href*="apps.apple.com"]) { display: none !important; }
`;

  const CSS_NOTIFICATIONS = `
svg[aria-label="Notifications"], svg[aria-label="Notifications "] { display: none !important; }
a[href="/notifications/"] { display: none !important; }
`;

  const CSS_MORE = `
svg[aria-label="Settings"], svg[aria-label="Paramètres"],
svg[aria-label="More"], svg[aria-label="Plus"] { display: none !important; }
`;

  /*
   * Re-show your own story in the tray. Built here rather than in the static CSS because it
   * needs the username, which is learned at runtime from the native nav.
   */
  function ownStoryCSS(user) {
    const u = String(user).replace(/["\\]/g, '');
    if (!u) return '';
    return 'html[data-igfocus="compose"] main a[href^="/stories/' + u + '/"] ' +
           '{ display: revert !important; }\n';
  }

  let styleEl = null;

  function applyStyles() {
    let css = CSS;
    if (settings.hideNotifications) css += CSS_NOTIFICATIONS;
    if (settings.hideMoreMenu) css += CSS_MORE;
    if (settings.username) css += ownStoryCSS(settings.username);
    // iOS Safari inflates text via text-size-adjust without touching layout widths (unlike
    // zoom, which would break Instagram's fixed-position headers and our own bar).
    const scale = Math.round(Number(settings.chatTextScale) || 100);
    if (scale !== 100 && scale >= 50 && scale <= 300) {
      // Scoped to an open conversation: the inbox list keeps Instagram's normal size.
      css += 'html[data-igfocus-thread="1"], html[data-igfocus-thread="1"] body ' +
             '{ -webkit-text-size-adjust: ' + scale + '% !important; ' +
             'text-size-adjust: ' + scale + '% !important; }\n';
    }
    /*
     * The message box is a form control (textarea or contenteditable). Text-size-adjust does
     * not reliably reach those, so size it explicitly from the same setting (16px x scale),
     * never below 18px — under 16px iOS also zooms the whole page whenever the box is focused.
     * Styling: comfortable line height, Instagram-blue caret, and a height cap so a long
     * message at 300% scrolls inside the box instead of pushing the conversation off screen.
     */
    const safeScale = scale >= 50 && scale <= 300 ? scale : 100;

    /*
     * PAGE SCALE. The app shows ~7 large conversations; mobile web shows ~13 small ones. So
     * zoom ALL of Instagram's page — header, search field, icons, rows — exactly
     * as if the phone were smaller. CSS zoom (unlike transform) re-flows: everything still
     * fills the screen width and long names truncate. Applied to Instagram's top-level
     * containers only, so our toolbar and settings panel keep their size. Which pages get it
     * is decided in markRoute() (data-igfocus-zoom): not inside a conversation (it has its own
     * text size), and not on reels/stories/the composer, whose full-screen layouts zoom breaks.
     */
    const iz = Math.round(Number(settings.pageZoom) || 100);
    if (iz !== 100 && iz >= 50 && iz <= 300) {
      css += 'html[data-igfocus-zoom="1"] body > *:not(#igfocus-bar):not(#igfocus-root):not(script):not(style) ' +
             '{ zoom: ' + (iz / 100) + ' !important; }\n';
    }

    // Optional extra text-only boost on the inbox, on top of the zoom.
    const inboxScale = Math.round(Number(settings.inboxTextScale) || 100);
    if (inboxScale !== 100 && inboxScale >= 50 && inboxScale <= 300) {
      css += 'html[data-igfocus-inbox="1"], html[data-igfocus-inbox="1"] body ' +
             '{ -webkit-text-size-adjust: ' + inboxScale + '% !important; ' +
             'text-size-adjust: ' + inboxScale + '% !important; }\n';
    }
    const boxPx = Math.max(18, Math.round(16 * safeScale / 100));
    const T = 'html[data-igfocus-thread="1"] ';
    const BOX = T + 'textarea, ' + T + '[contenteditable="true"], ' + T + '[role="textbox"]';
    css += BOX + ' { font-size: ' + boxPx + 'px !important; line-height: 1.25 !important; ' +
           'caret-color: #0095f6 !important; font-weight: 450 !important; ' +
           'letter-spacing: -0.01em !important; max-height: 38vh !important; ' +
           'overflow-y: auto !important; padding-top: 4px !important; padding-bottom: 4px !important; ' +
           '-webkit-font-smoothing: antialiased; }\n' +
           T + '[role="textbox"] * { font-size: inherit !important; line-height: inherit !important; }\n' +
           T + 'textarea::placeholder { font-size: ' + boxPx + 'px !important; opacity: .55 !important; }\n';

    if (!styleEl) {
      styleEl = document.createElement('style');
      styleEl.id = 'igfocus-style';
      // At document-start <head> may not exist yet.
      (document.head || document.documentElement).appendChild(styleEl);
    }
    styleEl.textContent = css;
  }

  applyStyles();

  /*
   * :has() is the ancestor-hiding mechanism above, but if it is unsupported (or Instagram
   * changes nesting so the selectors miss) the Reels icon would survive as a bare anchor.
   * This walks up from the anchor and hides its nav-item wrapper.
   *
   * SAFETY: it stops as soon as the candidate ancestor contains a second link. Without that
   * check a depth change in Instagram's markup could hide the entire nav — including
   * Messages — which would be far worse than leaving a Reels icon visible.
   */
  // Nav destinations that must survive no matter what. Search is /explore/ on mobile.
  const PROTECTED_NAV = 'a[href="/explore/"], a[href^="/direct"], a[href^="/explore/search"], ' +
                        'a[href="/notifications/"]';

  function hideNavItemFor(anchor) {
    let el = anchor;
    for (let i = 0; i < 4; i++) {
      const parent = el.parentElement;
      if (!parent) break;
      if (parent === document.body) break;
      const tag = parent.tagName;
      if (tag === 'NAV' || parent.getAttribute('role') === 'navigation') break;
      // Two independent stop conditions. Either alone should suffice; both are cheap, and
      // getting this wrong once already cost the user their search button.
      if (parent.querySelectorAll('a[href]').length > 1) break; // would swallow a sibling item
      if (parent.querySelector(PROTECTED_NAV)) break;           // would swallow search/messages
      el = parent;
    }
    // Final guard: never hide a subtree that still contains a protected destination.
    if (el !== anchor && el.querySelector(PROTECTED_NAV)) el = anchor;
    el.style.setProperty('display', 'none', 'important');
  }

  /*
   * Tag the nav container so the re-flow CSS can reach it without class names. Found via the
   * Messages link, which is the one nav item that is always present AND always allowed —
   * anchoring on Reels would fail once Reels is hidden, and on Home once Home is hidden.
   */
  const PRIMARY_PATHS = ['/', '/explore/', '/reels/', '/direct/inbox/', '/notifications/'];

  /*
   * Seeding on any /direct link was wrong: in the inbox EVERY conversation row is a
   * /direct/t/<id>/ link, so a thread row was mistaken for the nav bar. ensureFallbackBar()
   * then concluded a native bar existed and deleted our replacement half a second after
   * drawing it.
   *
   * A real nav is defined structurally instead: an ancestor holding at least TWO distinct
   * primary destinations. A conversation list has many links but only ever one primary.
   */
  function tagNavContainer() {
    document.querySelectorAll('[data-igfocus-nav]')
      .forEach((e) => e.removeAttribute('data-igfocus-nav'));

    const seeds = document.querySelectorAll(
      'a[href="/"], a[href="/explore/"], a[href="/reels/"], a[href="/direct/inbox/"]');

    for (const seed of seeds) {
      let el = seed.parentElement;
      for (let i = 0; i < 8 && el && el !== document.body; i++) {
        const found = new Set();
        el.querySelectorAll('a[href]').forEach((a) => {
          const h = a.getAttribute('href');
          if (PRIMARY_PATHS.indexOf(h) !== -1) found.add(h);
        });
        if (found.size >= 2) {
          /*
           * Only ever tag the BOTTOM bar. The top header also holds two primary destinations
           * (the heart -> /notifications/ and the DM icon), so it matched this test too — and
           * since tagged containers get display:none so our toolbar can replace them, we were
           * hiding the header that contains Instagram's "+" create button. That is almost
           * certainly why the story control could never be found.
           */
          let rect;
          try { rect = el.getBoundingClientRect(); } catch (_) { rect = null; }
          const vh = window.innerHeight || 0;
          const atBottom = !rect || vh === 0 || rect.bottom > vh * 0.65;
          /*
           * A tab bar is SHORT and holds no text field. Walking up 8 levels from a seed can
           * reach a page-sized wrapper that also spans the bottom edge; tagging that one hid
           * the whole page body — on /explore/ it took the search field with it.
           */
          const barSized = !rect || vh === 0 || rect.height < Math.max(120, vh * 0.2);
          const hasField = !!el.querySelector('input, textarea, [contenteditable="true"]');
          if (hasField || !barSized) break;   // climbing further only gets bigger
          if (atBottom) {
            el.setAttribute('data-igfocus-nav', '1');
            return;
          }
        }
        el = el.parentElement;
      }
    }
  }

  /*
   * offsetParent only reports display:none. Instagram can also park the nav at zero height,
   * with visibility:hidden, or translated off-screen — all of which would read as "visible"
   * and delete our replacement bar.
   */
  function isReallyVisible(el) {
    if (!el) return false;
    let cs, r;
    try { cs = getComputedStyle(el); r = el.getBoundingClientRect(); } catch (_) { return false; }
    if (cs.display === 'none' || cs.visibility === 'hidden') return false;
    if (parseFloat(cs.opacity || '1') === 0) return false;
    if (r.width < 40 || r.height < 20) return false;
    if (r.bottom < 0 || r.top > (window.innerHeight || 0)) return false;
    return true;
  }

  /*
   * JS backstop for the back arrow.
   *
   * SCOPE MATTERS. There are two different back arrows and only one is dead:
   *   - on the inbox ROOT (/direct/ or /direct/inbox/) it exits to the feed, which is blocked,
   *     so it is a dead control and should go;
   *   - inside a CONVERSATION (/direct/t/<id>/) it returns to the inbox list, which is the only
   *     way out of a thread on mobile. Hiding that one traps the user.
   * So this runs only on the inbox root, and additionally refuses to hide any anchor whose
   * destination classifies as allowed.
   */
  const BACK_NAME = /^(back|retour|revenir|précédent|precedent|go back)$/i;
  const INBOX_ROOT_RE = /^\/direct\/(inbox\/)?$/;
  let backHidden = 0;

  function hideBackControls() {
    backHidden = 0;

    // Only the inbox root has a back arrow pointing at something blocked.
    if (!INBOX_ROOT_RE.test(normalize(location.pathname))) return;

    document.querySelectorAll('[aria-label]').forEach((el) => {
      const name = (el.getAttribute('aria-label') || '').trim();
      if (!BACK_NAME.test(name)) return;

      const target = el.closest('a, button, [role="button"]') || el;
      if (target.querySelector(PROTECTED_NAV)) return; // never swallow search/messages

      // If it is a real link somewhere we allow, it is useful navigation — leave it alone.
      const href = target.getAttribute && target.getAttribute('href');
      if (href && href !== '/') {
        try {
          const dest = new URL(href, location.origin);
          if (dest.origin === location.origin &&
              classify(normalize(dest.pathname)).verdict === 'allow') return;
        } catch (_) { /* unparseable href — fall through and hide */ }
      }

      target.style.setProperty('display', 'none', 'important');
      backHidden++;
    });
  }

  /*
   * Put Notifications and "post a story" back into the bottom bar, in the slots Home and Reels
   * vacated.
   *
   * These are built by CLONING an existing nav cell rather than constructing one. Instagram's
   * styling lives entirely in hashed class names that rotate, so anything hand-built would look
   * subtly wrong and would drift. A clone inherits the exact classes, sizing and touch targets,
   * then only the href and the icon are swapped. cloneNode does not copy event listeners, and
   * an <a href> navigates on its own, so nothing is inherited that shouldn't be.
   */
  /*
   * Stories CANNOT be created from Instagram web. Verified against the live 2026-08 bundles
   * (17 MB, EN and FR): no configure_to_story endpoint, PolarisCreationMode is only
   * ["POST","PROFILE_PIC","PROFILE_PIC_POST_UPSELL"], PolarisCreationNavMenu lists Post /
   * Long-form video / Bulk upload / Live video / Ad / AI and no Story, and /create/story/ is a
   * vestigial route export with zero client consumers. Requesting the desktop site unlocks the
   * FEED composer only; installing as a PWA changes nothing.
   *
   * So hand off to the app. This is Instagram's OWN deep link, built by
   * PolarisLinkBuilder.buildIOSStoryCameraLink(). No DOM, no aria-labels, no locale table —
   * nothing that can rot when Instagram reskins.
   */

  /*
   * CORRECTION: Instagram mobile web DOES offer story posting. There is a "+" in the top-right
   * header, next to the heart, opening a menu with Post / Story; the story flow then offers
   * camera-or-library, editing and posting. (An earlier bundle analysis concluded otherwise —
   * it was reading logged-OUT bundles, and was simply wrong.)
   *
   * So drive the real control. We click ONLY the "+", then stop and let the user tap "Story"
   * themselves. That is deliberate: opening a file picker requires transient user activation,
   * and a synthetic click fired from a timer or observer callback after our own handler has
   * returned would lose it, leaving the picker silently never appearing.
   */
  /*
   * STRICT matching (v3.11). The old list accepted "new", "nouveau", "post", "add", "+" … and
   * a "whatever sits next to the heart" fallback, so on every page it grabbed SOME control —
   * a different one each time — clicked it, and navigated somewhere random. Now a candidate
   * must (1) carry an unambiguous create name, (2) sit in the top header strip, (3) be
   * visible, and (4) not be a link to some other page.
   */
  const CREATE_NAMES =
    /^(nouvelle publication|new post|cr[ée]er|create|new post or story|nouvelle publication ou story|publication ou story|post or story)$/i;

  const CLICKABLE = 'a, button, [role="button"], div[tabindex], [role="link"]';

  function createCandidateOk(el) {
    if (!el) return false;
    // Inside Instagram's own bottom bar (hidden by us, replaced by ours): a click on a hidden
    // element still reaches React's root listener, and the name check already passed.
    if (el.closest && el.closest('[data-igfocus-nav="1"]')) return true;
    let r;
    try { r = el.getBoundingClientRect(); } catch (_) { return false; }
    const vh = window.innerHeight || 0;
    if (r.width === 0 || r.height === 0) return false;       // hidden
    if (vh && r.top > vh * 0.2) return false;                 // not in the header strip
    const a = el.closest('a[href]');
    if (a) {
      const h = a.getAttribute('href') || '';
      if (h && h !== '#' && !h.startsWith('/create')) return false;   // a link elsewhere
    }
    return true;
  }

  function findCreateControl() {
    for (const el of document.querySelectorAll('[aria-label]')) {
      const n = (el.getAttribute('aria-label') || '').trim();
      if (n && CREATE_NAMES.test(n)) {
        const c = el.closest(CLICKABLE) || el;
        if (createCandidateOk(c)) return c;
      }
    }
    // Instagram labels many icons with an SVG <title> instead of aria-label.
    for (const t of document.querySelectorAll('svg title')) {
      const n = (t.textContent || '').trim();
      if (n && CREATE_NAMES.test(n)) {
        const svg = t.closest('svg');
        const c = (svg && svg.closest(CLICKABLE)) || svg;
        if (createCandidateOk(c)) return c;
      }
    }
    return null;
  }

  function openCreateMenu() {
    const el = findCreateControl();
    if (!el) return false;
    try { el.click(); return true; } catch (_) { return false; }
  }

  const INJECT = [
    { key: 'notifications', href: '/notifications/', label: 'Notifications',
      path: 'M16.792 3.904A4.989 4.989 0 0 1 21.5 9.122c0 3.072-2.652 4.959-5.197 7.222-2.512 2.243-3.865 3.469-4.303 3.752-.477-.309-2.143-1.823-4.303-3.752C5.152 14.081 2.5 12.194 2.5 9.122a4.989 4.989 0 0 1 4.708-5.218 4.21 4.21 0 0 1 3.675 1.941c.84 1.175.98 1.763 1.12 1.763s.278-.588 1.11-1.766a4.17 4.17 0 0 1 3.679-1.938m0-2a6.04 6.04 0 0 0-4.797 2.127 6.052 6.052 0 0 0-4.787-2.127A6.985 6.985 0 0 0 .5 9.122c0 3.61 2.55 5.827 5.015 7.97.283.246.569.494.853.747l1.027.918a44.998 44.998 0 0 0 3.518 3.018 2 2 0 0 0 2.174 0 45.263 45.263 0 0 0 3.626-3.115l.922-.824c.293-.26.59-.519.885-.774 2.334-2.025 4.98-4.32 4.98-7.94a6.985 6.985 0 0 0-6.708-7.218Z' },
    { key: 'story', href: '#', label: 'Post a story',
      path: 'M2 12h20M12 2v20' },
  ];

  function injectNavItems() {
    const container = document.querySelector('[data-igfocus-nav="1"]');
    if (!container) return;

    // A surviving, allowed cell to use as the style donor.
    const donorLink = container.querySelector('a[href^="/direct"]');
    if (!donorLink) return;

    // The donor cell is the direct child of the container that holds that link.
    let donorCell = donorLink;
    while (donorCell.parentElement && donorCell.parentElement !== container) {
      donorCell = donorCell.parentElement;
    }
    if (donorCell.parentElement !== container) return;

    for (const spec of INJECT) {
      if (container.querySelector('[data-igf-item="' + spec.key + '"]')) continue;

      const cell = donorCell.cloneNode(true);
      cell.setAttribute('data-igf-item', spec.key);
      cell.style.removeProperty('display');

      const link = cell.matches('a') ? cell : cell.querySelector('a');
      if (!link) continue;
      link.setAttribute('href', spec.href);
      link.setAttribute('aria-label', spec.label);
      link.removeAttribute('aria-current');

      const svg = cell.querySelector('svg');
      if (svg) {
        svg.setAttribute('viewBox', '0 0 24 24');
        svg.setAttribute('aria-label', spec.label);
        svg.innerHTML = '<path d="' + spec.path + '" fill="none" stroke="currentColor" ' +
                        'stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>';
      }
      // Drop any unread-count badge or image cloned from the donor.
      cell.querySelectorAll('img').forEach((n) => n.remove());

      container.appendChild(cell);
    }
  }

  /*
   * Instagram hides its bottom bar completely inside the inbox and inside threads, which is
   * where this tool is used most — so there is no native nav to clone there, and no way to
   * reach search, notifications, your profile or the composer without going somewhere else
   * first. This builds a replacement bar and shows it ONLY when the native one is absent.
   *
   * Lives in a shadow root so Instagram's stylesheet cannot reach it and our own aggressive
   * hiding rules cannot accidentally match it.
   */
  const BAR_ITEMS = [
    { key: 'chat', href: '/direct/inbox/', label: 'Messages',
      d: 'M21 11.5a8.4 8.4 0 0 1-9 8.4 9.6 9.6 0 0 1-2.6-.4L4 21l1.6-4.2A8.2 8.2 0 0 1 3 11.5a8.4 8.4 0 0 1 9-8.4 8.4 8.4 0 0 1 9 8.4Z' },
    { key: 'search', href: '/explore/search/', label: 'Search',
      d: 'M10.5 3a7.5 7.5 0 1 0 0 15 7.5 7.5 0 0 0 0-15Zm10 18-5.2-5.2' },
    { key: 'notifications', href: '/notifications/', label: 'Notifications',
      d: 'M12 21s-7.5-4.35-7.5-9.75A4.25 4.25 0 0 1 12 8.4a4.25 4.25 0 0 1 7.5 2.85C19.5 16.65 12 21 12 21Z' },
    { key: 'story', href: '#', label: 'Post a story',
      d: 'M12 4v16M4 12h16' },
    { key: 'profile', href: null, label: 'Profile',
      d: 'M12 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8Zm0 2c-4 0-7 2.2-7 5v1h14v-1c0-2.8-3-5-7-5Z' },
  ];

  /*
   * Your own profile URL needs your username, and there is no stable route to "me" on web.
   * So capture it opportunistically: whenever the NATIVE nav is on screen it contains exactly
   * one single-segment profile link, and that is you. Persist it, and fall back to
   * /accounts/edit/ (which is allowed, and shows your username) until we have seen it.
   */
  /*
   * The native nav is absent on every Messages page, so captureUsername() below almost never
   * ran and the Profile button fell back to /accounts/edit/ ("Edit profile"). Ask Instagram
   * directly instead — the same endpoint its own web client calls for the logged-in account.
   * Keyed on ds_user_id so switching accounts re-learns the name. One request per session at
   * most; on any failure the old fallbacks still apply.
   */
  let usernameFetchTried = false;

  function currentUserId() {
    const m = /(?:^|;\s*)ds_user_id=(\d+)/.exec(document.cookie || '');
    return m ? m[1] : '';
  }

  function fetchUsername() {
    const uid = currentUserId();
    if (!uid) return;
    if (settings.username && settings.usernameFor === uid) return;
    if (usernameFetchTried) return;
    usernameFetchTried = true;
    fetch('/api/v1/accounts/current_user/?edit=true', {
      credentials: 'include',
      headers: { 'X-IG-App-ID': '936619743392459', 'X-Requested-With': 'XMLHttpRequest' },
    })
      .then((r) => (r.ok ? r.json() : null))
      .then((j) => {
        const u = j && j.user && j.user.username;
        if (u && USERNAME_RE.test(u)) {
          settings.username = u;
          settings.usernameFor = uid;
          saveSettings(settings);
          applyStyles();
          syncBarHrefs();
          updateDebug();
        }
      })
      .catch(() => {});
  }

  function captureUsername() {
    fetchUsername();
    // Fallback: on the Edit profile page the username field holds it.
    if (!settings.username && /^\/accounts\/edit\//.test(normalize(location.pathname))) {
      const f = document.querySelector('input[name="username"]');
      const v = f && (f.value || '').trim();
      if (v && USERNAME_RE.test(v)) {
        settings.username = v;
        settings.usernameFor = currentUserId();
        saveSettings(settings);
        applyStyles();
        syncBarHrefs();
        return;
      }
    }
    if (settings.username) return;
    const nav = document.querySelector('[data-igfocus-nav="1"]');
    if (!nav) return;
    for (const a of nav.querySelectorAll('a[href^="/"]')) {
      const segs = (a.getAttribute('href') || '').split('/').filter(Boolean);
      if (segs.length === 1 && USERNAME_RE.test(segs[0]) && !RESERVED.has(segs[0].toLowerCase())) {
        settings.username = segs[0];
        settings.usernameFor = currentUserId();
        saveSettings(settings);
        applyStyles();   // the own-story rule needs the username; rebuild now that we have it
        return;
      }
    }
  }

  /*
   * Posting a story is a MODAL, not a route. /create/story/ does not exist — Instagram 404s
   * it and bounces to "/", which the router then sends to the inbox, which is exactly the
   * "add a story redirects me to inbox" symptom.
   *
   * So drive Instagram's own control instead: find it by accessible name and click it, which
   * opens the real sheet with the photo/video picker. The control still exists in the DOM even
   * though our CSS hides the native nav — a click dispatched at a hidden element still reaches
   * React's delegated listener at the document root.
   *
   * Names come from Instagram's own PolarisNavigationStrings, EN and FR.
   */
  /*
   * SAFARI ZOOM CHECK. Screenshots showed Instagram's TABLET layout (icon rail down the left,
   * no search field on Explore, half-size text) on an iPhone: Safari's per-site page zoom was
   * at ~50%, so the page believed the screen was ~800px wide. No CSS can undo that — the layout
   * decision is Instagram's — so detect it and tell the user how to fix it, once per session.
   * In portrait at 100% zoom, innerWidth ~= the narrow side of the screen.
   */
  function safariZoomRatio() {
    try {
      const narrow = Math.min(screen.width, screen.height);
      if (!narrow || !window.innerWidth) return 1;
      if (window.innerHeight < window.innerWidth) return 1;   // landscape: skip
      return narrow / window.innerWidth;                         // ~0.5 when zoomed to 50%
    } catch (_) { return 1; }
  }

  function checkSafariZoom() {
    const r = safariZoomRatio();
    if (r > 0.87) return;
    try {
      if (sessionStorage.getItem('igfocus:zoomWarned')) return;
      sessionStorage.setItem('igfocus:zoomWarned', '1');
    } catch (_) {}
    const pct = Math.round(r * 100);
    const t = document.createElement('div');
    t.textContent = 'Safari is zoomed out to about ' + pct + '% on Instagram, so it shows the tablet ' +
      'layout with tiny text. Tap the page menu left of the address (or aA), then tap the big A ' +
      'until it reads 100%. Tap to close.';
    t.style.cssText = 'position:fixed;left:12px;right:12px;top:12px;z-index:2147483600;' +
      'background:#ff3040;color:#fff;padding:14px 16px;border-radius:14px;' +
      'font:600 15px/1.35 -apple-system,system-ui,sans-serif;box-shadow:0 6px 24px rgba(0,0,0,.25);';
    t.addEventListener('click', () => t.remove());
    document.body.appendChild(t);
  }

  function toast(msg) {
    const t = document.createElement('div');
    t.textContent = msg;
    t.style.cssText = 'position:fixed;left:50%;bottom:110px;transform:translateX(-50%);' +
      'z-index:2147483600;background:#222;color:#fff;padding:10px 14px;border-radius:10px;' +
      'font:14px -apple-system,system-ui,sans-serif;max-width:80vw;text-align:center;';
    document.body.appendChild(t);
    setTimeout(() => t.remove(), 3200);
  }

  let barRoot = null;

  function ensureFallbackBar() {
    /*
     * Our bar is now shown EVERYWHERE, and Instagram's own is hidden (see the CSS keyed on
     * data-igfocus-bar). Swapping between the two meant navigation moved and changed shape
     * depending on the page, and vanished entirely in the inbox. One consistent bar is both
     * simpler and the thing that makes this read as an app rather than a patched website.
     *
     * The native nav stays in the DOM, just hidden, so captureUsername() can still read your
     * profile link out of it.
     */
    /*
     * Hidden inside a CONVERSATION (/direct/t/<id>/), kept on the inbox list.
     * In a thread the bar sits over the message composer and there is nowhere useful to go from
     * mid-conversation anyway; the thread's own back arrow returns you to the inbox, where the
     * bar reappears. The inbox list keeps it, since that was the original reason for building it.
     */
    /*
     * Surfaces where our bar must get out of the way:
     *   - inside a conversation, where it sits over the message composer;
     *   - inside the story composer, where it covers the publish button and the editing
     *     controls along the bottom edge.
     * Both have their own way back, so hiding it strands nobody.
     */
    const path = normalize(location.pathname);
    const inThread = /^\/direct\/t\//.test(path);
    const inComposer = /^\/create\//.test(path);

    let host = document.getElementById('igfocus-bar');
    if (inThread || inComposer) {
      if (host) { host.remove(); barRoot = null; }
      document.documentElement.removeAttribute('data-igfocus-bar');
      return;
    }

    document.documentElement.setAttribute('data-igfocus-bar', '1');
    if (host) { syncBarHrefs(); return; }

    host = document.createElement('div');
    host.id = 'igfocus-bar';
    document.body.appendChild(host);
    barRoot = host.attachShadow({ mode: 'open' });

    const items = BAR_ITEMS.map((it) =>
      '<a part="item" data-k="' + it.key + '" href="#" aria-label="' + it.label + '">' +
      '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="' + it.d + '" fill="none" ' +
      'stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>' +
      '</svg></a>').join('');

    /*
     * Styled after the app's floating tab bar (iOS, 2026): a rounded translucent pill that
     * floats above the home indicator, dark outline icons, and a soft grey capsule behind the
     * current tab. Light and dark variants follow the system appearance, like the app.
     */
    barRoot.innerHTML =
      '<style>' +
      ':host{all:initial;}' +
      '.bar{position:fixed;left:16px;right:16px;bottom:calc(10px + env(safe-area-inset-bottom));' +
      'z-index:2147483000;height:64px;box-sizing:border-box;padding:0 6px;' +
      'display:flex;justify-content:space-between;align-items:center;' +
      'background:rgba(250,250,250,.82);-webkit-backdrop-filter:blur(22px) saturate(180%);' +
      'backdrop-filter:blur(22px) saturate(180%);border:1px solid rgba(0,0,0,.10);' +
      'border-radius:32px;box-shadow:0 8px 28px rgba(0,0,0,.12);}' +
      'a{flex:1;display:flex;align-items:center;justify-content:center;height:52px;' +
      'border-radius:26px;color:#0c0c0c;text-decoration:none;' +
      '-webkit-tap-highlight-color:transparent;transition:background .15s;}' +
      'a.on{background:rgba(0,0,0,.08);}' +
      'a:active{background:rgba(0,0,0,.12);}' +
      'svg{width:28px;height:28px;}' +
      'a.on svg path{stroke-width:2.4;}' +
      '@media (prefers-color-scheme: dark){' +
      '.bar{background:rgba(28,28,30,.82);border-color:rgba(255,255,255,.12);box-shadow:0 8px 28px rgba(0,0,0,.5);}' +
      'a{color:#f5f5f5;}a.on{background:rgba(255,255,255,.14);}a:active{background:rgba(255,255,255,.2);}}' +
      '</style><nav class="bar">' + items + '</nav>';

    /*
     * Story hands off to the native app. Deliberately NO preventDefault: letting the anchor
     * navigate natively preserves the user-activation that iOS requires to switch apps.
     * Assigning location.href from a handler is less reliable.
     */
    barRoot.addEventListener('click', (e) => {
      const a = e.target && e.target.closest && e.target.closest('a[data-k="story"]');
      if (!a) return;

      /*
       * ALWAYS preventDefault. The previous version fell back to the instagram:// scheme when
       * the control was not found, and an unhandled scheme makes Safari show a hard
       * "cannot open the page" error — strictly worse than doing nothing. Never navigate
       * anywhere we have not verified.
       */
      e.preventDefault();
      // Only on the (stripped) home page does Instagram's phone layout have its +.
      if (segments(normalize(location.pathname)).length === 0 && openCreateMenu()) {
        toast('Choose "Story" in the menu');
        return;
      }
      /*
       * No create control on this page — it only exists in the home-feed header. Enter compose
       * mode (which permits "/" briefly with the feed stripped) and go there. On arrival the
       * boot path clicks the + for us; the user then taps "Story", and because THAT tap is real
       * the photo picker gets the user activation it requires.
       */
      enterCompose();
      toast('Opening the composer…');
      location.assign('/');
    });

    syncBarHrefs();
  }

  function syncBarHrefs() {
    if (!barRoot) return;
    for (const it of BAR_ITEMS) {
      const a = barRoot.querySelector('[data-k="' + it.key + '"]');
      if (!a) continue;
      const href = it.key === 'profile'
        ? (settings.username ? '/' + settings.username + '/' : '/accounts/edit/')
        : it.href;
      a.setAttribute('href', href);
      // Highlight the current tab, like the app's capsule.
      const p = normalize(location.pathname);
      const on =
        (it.key === 'chat' && p.startsWith('/direct/')) ||
        (it.key === 'search' && p.startsWith('/explore/')) ||
        (it.key === 'notifications' && p.startsWith('/notifications/')) ||
        (it.key === 'profile' && (href === p || p.startsWith('/accounts/')));
      a.classList.toggle('on', !!on);
    }
  }

  /*
   * The NOTES TRAY at the top of the inbox: a horizontal row of avatars (yours first) with
   * a speech bubble holding a short note or the song someone is playing. No stable href or
   * locale-proof label marks it, so it is found STRUCTURALLY: the horizontally scrollable
   * container, above the first conversation row, that holds several avatar images and no
   * conversation link. A localized-text probe ("Your note" / "Votre note") backs it up.
   *
   * SAFETY: never hide anything that contains a conversation link or a text field, or that
   * is taller than a third of the screen — getting it wrong must never cost the inbox itself.
   */
  const NOTE_TEXT = /^(your note|votre note|ta note|note\.{0,3}|notes)$/i;
  let notesHidden = 0;
  let notesLastScan = 0;
  let notesRetry = 0;

  function notesSafeToHide(el, vh) {
    if (!el || el === document.body || el === document.documentElement) return false;
    if (el.querySelector('a[href^="/direct/t/"], input, textarea, [contenteditable="true"]')) return false;
    let r;
    try { r = el.getBoundingClientRect(); } catch (_) { return false; }
    return r.height > 0 && r.height < vh * 0.34 && r.top < vh * 0.5;
  }

  // Does `p` show anything outside `except`? Text, media, icons and controls count.
  function hasOtherContent(p, except) {
    for (const child of p.children) {
      if (child === except) continue;
      if ((child.textContent || '').trim()) return true;
      if (child.matches('img, svg, video, canvas, input, textarea, button, a') ||
          child.querySelector('img, svg, video, canvas, input, textarea, button, a, [role="button"]')) {
        return true;
      }
    }
    return false;
  }

  function hideNotesTray() {
    notesHidden = document.querySelectorAll('[data-igf-notes]').length;
    const onInbox = INBOX_ROOT_RE.test(normalize(location.pathname));
    if (!settings.hideNotes || !onInbox) {
      document.querySelectorAll('[data-igf-notes]').forEach((el) => {
        delete el.dataset.igfNotes;
        el.style.removeProperty('display');
      });
      document.querySelectorAll('[data-igf-notes-relaxed]').forEach((el) => {
        delete el.dataset.igfNotesRelaxed;
        el.style.removeProperty('height');
        el.style.removeProperty('min-height');
      });
      notesHidden = 0;
      return;
    }
    if (notesHidden) return;   // already found; Instagram re-renders are caught next sweep
    // The search below walks every image/text node; on a phone, at most once a second.
    const now = Date.now();
    if (now - notesLastScan < 1000) {
      if (!notesRetry) notesRetry = setTimeout(() => { notesRetry = 0; scheduleCosmetics(); }, 1000);
      return;
    }
    notesLastScan = now;

    const vh = window.innerHeight || 0;
    if (!vh) return;

    const mark = (el) => {
      /*
       * Hiding the row alone left a blank band: the row sits inside wrappers that have no
       * content of their own but keep their height (padding, a fixed height, a min-height).
       * So climb while the parent holds NOTHING else visible — no text, image, icon or
       * control outside the row — and hide that wrapper instead. Then relax any fixed height
       * on the next few short ancestors so the conversation list can move up.
       */
      let target = el;
      for (let i = 0; i < 8; i++) {
        const p = target.parentElement;
        if (!p || p === document.body || !notesSafeToHide(p, vh)) break;
        if (hasOtherContent(p, target)) break;
        target = p;
      }
      target.dataset.igfNotes = '1';
      target.style.setProperty('display', 'none', 'important');
      notesHidden++;

      let a = target.parentElement;
      for (let i = 0; i < 4 && a && a !== document.body; i++) {
        let r;
        try { r = a.getBoundingClientRect(); } catch (_) { break; }
        if (r.height > vh * 0.45) break;          // reached the page body — leave it alone
        a.dataset.igfNotesRelaxed = '1';
        a.style.setProperty('height', 'auto', 'important');
        a.style.setProperty('min-height', '0', 'important');
        a = a.parentElement;
      }
    };

    /*
     * v3.5.0 anchored on the first conversation LINK and gave up when there was none — but on
     * mobile web conversation rows are clickable divs, not <a>, so it never ran at all.
     *
     * What actually distinguishes the tray from everything else on the inbox is GEOMETRY:
     * it is the only place where avatars sit SIDE BY SIDE. Conversation rows stack their
     * avatars vertically. So: take avatar-sized images in the top half of the screen, climb
     * from each to the SMALLEST ancestor holding two or more of them on the same line, and
     * hide that. Smallest matters — one level higher would include the header.
     */
    const avatars = [];
    for (const img of document.querySelectorAll('img')) {
      let r;
      try { r = img.getBoundingClientRect(); } catch (_) { continue; }
      if (r.width < 28 || r.width > 140 || r.height < 28) continue;
      if (r.top < 0 || r.top > vh * 0.5) continue;
      avatars.push({ img, r });
    }

    const sideBySide = (el) => {
      const inside = avatars.filter((a) => el.contains(a.img));
      for (let i = 0; i < inside.length; i++) {
        for (let j = i + 1; j < inside.length; j++) {
          const a = inside[i].r, b = inside[j].r;
          if (Math.abs(a.top - b.top) < 16 && Math.abs(a.left - b.left) > a.width * 0.8) return true;
        }
      }
      return false;
    };

    for (const { img } of avatars) {
      let el = img.parentElement;
      for (let i = 0; i < 14 && el && el !== document.body; i++) {
        if (sideBySide(el)) {
          if (notesSafeToHide(el, vh)) { mark(el); return; }
          break;
        }
        el = el.parentElement;
      }
    }

    // Backup: the "Your note" caption under your own avatar. Climb only until the ancestor
    // holds a second image (a friend's avatar) — that is the row; higher is the header.
    for (const el of document.querySelectorAll('span, div')) {
      if (el.children.length || !NOTE_TEXT.test((el.textContent || '').trim())) continue;
      let cur = el.parentElement;
      for (let i = 0; i < 14 && cur && cur !== document.body; i++) {
        if (cur.querySelectorAll('img').length >= 2) {
          if (notesSafeToHide(cur, vh)) { mark(cur); return; }
          break;
        }
        cur = cur.parentElement;
      }
    }
  }

  function sweep() {
    tagNavContainer();
    hideBackControls();
    hideNotesTray();
    reelSweep();
    injectNavItems();
    captureUsername();
    armComposeClick();
    composeKeepAlive();
    ensureFallbackBar();

    // Reels nav entry, belt and braces alongside the CSS.
    document.querySelectorAll('a[href="/reels/"]').forEach((a) => {
      a.setAttribute('tabindex', '-1');
      a.setAttribute('aria-hidden', 'true');
      hideNavItemFor(a);
    });

    // Any surviving reel link becomes inert unless we are inside a DM thread (where a
    // friend's shared reel must stay clickable).
    const inDM = location.pathname.startsWith('/direct/');
    if (!inDM) {
      document.querySelectorAll('a[href*="/reel/"]').forEach((a) => {
        if (a.dataset.igfBound) return;
        a.dataset.igfBound = '1';
        a.addEventListener('click', (e) => {
          e.preventDefault();
          e.stopPropagation();
        }, true);
      });
    }
  }

  // Debounced so infinite scroll on a profile grid doesn't thrash the CPU — this runs on a
  // phone and battery matters.
  let sweepQueued = false;
  function scheduleCosmetics() {
    if (sweepQueued) return;
    sweepQueued = true;
    requestAnimationFrame(() => {
      sweepQueued = false;
      try { sweep(); } catch (e) { console.warn('[IG Focus] sweep error', e); }
    });
  }

  function startObserver() {
    // Also re-check the route here. Instagram rendering new DOM is the earliest reliable
    // signal that a client-side navigation happened, and it beats waiting for the poll.
    const obs = new MutationObserver(() => {
      onRouteChange();
      scheduleCosmetics();
    });
    obs.observe(document.documentElement, { childList: true, subtree: true });
    scheduleCosmetics();
  }

  // ─────────────────────────────────────────────────────────────────────────
  // In-page settings panel
  //
  // Userscripts has no options page, and iOS has no chrome://extensions equivalent, so
  // settings have to live inside the page. Shadow DOM keeps Instagram's stylesheet (and
  // our own aggressive CSS) from touching it.
  // ─────────────────────────────────────────────────────────────────────────

  function buildPanel() {
    if (document.getElementById('igfocus-root')) return;

    const host = document.createElement('div');
    host.id = 'igfocus-root';
    host.style.cssText = 'position:fixed;z-index:2147483647;bottom:0;right:0;';
    document.body.appendChild(host);

    const root = host.attachShadow({ mode: 'open' });
    root.innerHTML = `
      <style>
        :host { all: initial; }
        .fab {
          position: fixed; bottom: calc(92px + env(safe-area-inset-bottom)); right: 14px;
          width: 44px; height: 44px; border-radius: 22px;
          background: #111; color: #fff; border: 1px solid #333;
          font: 600 15px/44px -apple-system, system-ui, sans-serif;
          text-align: center; cursor: pointer; opacity: .5;
        }
        .fab:active { opacity: 1; }
        .sheet {
          position: fixed; inset: auto 0 0 0;
          background: #0b0b0b; color: #f2f2f2;
          font: 15px/1.4 -apple-system, system-ui, sans-serif;
          border-top: 1px solid #2a2a2a;
          border-radius: 14px 14px 0 0;
          padding: 14px 16px calc(22px + env(safe-area-inset-bottom));
          display: none; max-height: 80vh; overflow: auto;
        }
        .sheet.open { display: block; }
        h2 { margin: 4px 0 12px; font-size: 17px; }
        label {
          display: flex; align-items: center; justify-content: space-between;
          min-height: 44px; gap: 12px; border-bottom: 1px solid #1c1c1c;
        }
        label:last-of-type { border-bottom: 0; }
        input[type=checkbox] { width: 22px; height: 22px; }
        input[type=text] {
          background: #1a1a1a; color: #f2f2f2; border: 1px solid #333;
          border-radius: 8px; padding: 8px; width: 160px; font-size: 15px;
        }
        .row { display:flex; gap:10px; margin-top:14px; }
        button.act, a.act {
          flex: 1; min-height: 44px; border-radius: 10px; border: 1px solid #333;
          background: #1a1a1a; color: #f2f2f2; font-size: 15px;
          display: flex; align-items: center; justify-content: center;
          text-decoration: none; -webkit-tap-highlight-color: transparent;
        }
        .note { color:#888; font-size:12px; margin-top:10px; }
        .dbg {
          margin-top: 12px; padding: 8px; border-radius: 8px;
          background: #141414; border: 1px solid #262626;
          color: #7fd1a0; font: 11px/1.5 ui-monospace, Menlo, monospace;
          white-space: pre-wrap; word-break: break-all;
        }
      </style>
      <div class="fab" part="fab">IF</div>
      <div class="sheet">
        <h2>IG Focus</h2>
        <label>Hide notifications <input type="checkbox" data-k="hideNotifications"></label>
        <label>Hide More menu <input type="checkbox" data-k="hideMoreMenu"></label>
        <label>Hide notes (inbox) <input type="checkbox" data-k="hideNotes"></label>
        <label>Allow search <input type="checkbox" data-k="allowExploreSearch"></label>
        <label>Reels open as posts <input type="checkbox" data-k="rewriteReelToPost"></label>
        <label>Landing route <input type="text" data-k="fallback"></label>
        <label>Page scale % <input type="text" inputmode="numeric" data-k="pageZoom"></label>
        <label>Inbox text size % <input type="text" inputmode="numeric" data-k="inboxTextScale"></label>
        <label>Chat text size % <input type="text" inputmode="numeric" data-k="chatTextScale"></label>
        <div class="row">
          <a class="act" data-story-link>Story camera</a>
          <button class="act" data-go="/notifications/">Notifications</button>
        </div>
        <div class="dbg" data-dbg>route: —</div>
        <div class="row">
          <button class="act" data-a="close">Done</button>
        </div>
        <div class="note">"Reels open as posts" is untested — if reels break, turn it off.
        "Post a story" opens Instagram's own composer.</div>
      </div>
    `;

    const sheet = root.querySelector('.sheet');
    const storyLink = root.querySelector('[data-story-link]');
    if (storyLink) {
      storyLink.setAttribute('href', '#');
      storyLink.addEventListener('click', (e) => {
        e.preventDefault();
        sheet.classList.remove('open');
        if (segments(normalize(location.pathname)).length === 0 && openCreateMenu()) {
          toast('Choose "Story" in the menu'); return;
        }
        enterCompose();
        toast('Opening the composer…');
        location.assign('/');
      });
    }
    dbgEl = root.querySelector('[data-dbg]');
    updateDebug();

    const sync = () => {
      root.querySelectorAll('[data-k]').forEach((el) => {
        const k = el.dataset.k;
        if (el.type === 'checkbox') el.checked = !!settings[k];
        else el.value = settings[k];
      });
    };
    sync();

    root.querySelector('.fab').addEventListener('click', () => {
      sheet.classList.toggle('open');
      sync();
    });

    root.querySelectorAll('[data-k]').forEach((el) => {
      el.addEventListener('change', () => {
        const k = el.dataset.k;
        settings[k] = el.type === 'checkbox' ? el.checked : el.value;
        saveSettings(settings);
        applyStyles();
        scheduleCosmetics();
      });
    });

    // Quick actions. Instagram's own Create control is not reliably rendered on mobile web,
    // so these navigate directly rather than depending on its nav chrome existing.
    root.querySelectorAll('[data-go]').forEach((btn) => {
      btn.addEventListener('click', () => {
        sheet.classList.remove('open');
        location.assign(btn.dataset.go);
      });
    });

    root.querySelectorAll('[data-a]').forEach((btn) => {
      btn.addEventListener('click', () => {
        sheet.classList.remove('open');
      });
    });

    // Reachable even if the button fails to render: instagram.com/#igfocus
    const openFromHash = () => {
      if (location.hash === '#igfocus') { sheet.classList.add('open'); sync(); }
    };
    window.addEventListener('hashchange', openFromHash);
    openFromHash();
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Boot
  // ─────────────────────────────────────────────────────────────────────────

  // Route enforcement runs immediately at document-start — before Instagram boots — so a
  // blocked URL never gets the chance to render.
  enforce();

  function onReady() {
    applyStyles();
    setTimeout(checkSafariZoom, 1500);
    startObserver();
    buildPanel();
    onRouteChange();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', onReady, { once: true });
  } else {
    onReady();
  }
})();
