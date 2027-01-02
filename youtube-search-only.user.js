// ==UserScript==
// @name         YouTube: Search Only
// @namespace    swann.youtube-search-only
// @version      1.6.0
// @description  Removes YouTube Shorts, recommendations, comments and ads. Videos are reachable only through YouTube's own search.
// @author       swann
// @match        *://*.youtube.com/*
// @match        *://*.youtube-nocookie.com/*
// @match        *://*.youtubekids.com/*
// @run-at       document-start
// @inject-into  page
// @grant        none
// @noframes     false
// @updateURL    https://raw.githubusercontent.com/swannbessa/no_distraction/main/youtube-search-only.meta.js
// @downloadURL  https://raw.githubusercontent.com/swannbessa/no_distraction/main/youtube-search-only.user.js
// ==/UserScript==

/*
 * ============================================================================
 * IF NOTHING HAPPENS AT ALL — READ THIS FIRST
 * ============================================================================
 *
 * Change `@inject-into page` to `@inject-into content` at the top of this file.
 *
 * WHY. Page-context injection works by putting a <script> into the page, which
 * is subject to that page's Content-Security-Policy. YouTube serves three
 * enforcing policies, including `strict-dynamic` (which voids the https:
 * allowlist) and `require-trusted-types-for 'script'` (which makes assigning
 * .src from a string throw). If your userscript manager injects that way, the
 * script is refused and NOTHING runs — no error you will see on a phone.
 *
 * The sibling IG Focus script in this repo hit exactly this on Instagram and
 * switched to content context in v1.1.0. YouTube's CSP is stricter, so treat
 * page context as the optimistic setting, not the safe one.
 *
 * WHAT YOU LOSE by switching to content:
 *   - Pre-roll / mid-roll ad blocking. The JSON.parse and fetch patches in
 *     section 5b only work in the page's own JS context. Banner ads, in-feed
 *     ads, overlay ads and the skip-button fallback all still work.
 *   - The player-API autoplay call. The DOM toggle and the `ended` handler
 *     still work, so autoplay is still stopped, just less authoritatively.
 *
 * WHAT STILL WORKS EITHER WAY: every Shorts surface, every recommendation
 * surface, the home replacement, URL blocking, and SPA re-application. Those
 * are all DOM-level and context-independent.
 * ============================================================================
 */

/*
 * ============================================================================
 * READ THIS FIRST
 * ============================================================================
 *
 * INSTALL (iPhone, no Xcode, no signing, no weekly refresh):
 *   1. App Store -> install "Userscripts" (free, open source, by quoid).
 *   2. Settings -> Apps -> Safari -> Extensions -> Userscripts -> ON,
 *      then set its permission for youtube.com to "Allow on All Websites".
 *      (If you leave it on "Ask", the first page load of each day is unprotected.)
 *   3. Open the Userscripts app, pick a scripts directory, tap + -> New Script,
 *      paste this whole file, save.
 *   4. Open youtube.com in Safari and work through the VERIFY list below.
 *
 * WHAT A USERSCRIPT CANNOT DO — be aware of these, they are not bugs:
 *
 *   1. NO NETWORK-LAYER BLOCKING. A Safari extension can cancel a /shorts/
 *      request before it leaves the device. A userscript is JavaScript on the
 *      page, so the request completes and this script redirects at
 *      document-start instead. The page is hidden until that decision is made,
 *      so you should not SEE a Short — but bytes were fetched.
 *
 *   2. NO IN-APP BROWSER COVERAGE. Tapping a YouTube link inside Slack, Messages
 *      or Discord opens SFSafariViewController, which runs no extensions at all.
 *      Content blockers work there; userscripts do not. Those links are
 *      unprotected. Long-press -> "Open in Safari" to get protection.
 *
 *   3. THE YOUTUBE APP STILL HIJACKS LINKS. youtube.com claims universal-link
 *      ownership of /* for the native app, so a Short tapped in another app may
 *      open the YouTube app and never reach Safari. Nothing running inside a
 *      browser can prevent that. Delete the app, or long-press -> Open in Safari.
 *
 * WHY @inject-into page:
 *   Turning autoplay off properly means calling YouTube's own player object,
 *   which lives in the page's JavaScript context. Running in that context also
 *   sidesteps YouTube's CSP entirely (three enforcing policies including
 *   require-trusted-types-for 'script'), which would block a script tag injected
 *   from an isolated context. Nothing critical depends on it — if your manager
 *   ignores the directive, only the autoplay call degrades.
 *
 * VERIFY (open each, confirm the expected result):
 *   youtube.com                   -> search panel, no feed
 *   search for anything           -> results fine, zero Shorts, no Shorts chip
 *   open a video                  -> plays; no related list; NO comments
 *   let it end                    -> no suggestion grid, does not auto-advance
 *   pause it                      -> no "more videos" overlay
 *   paste a /shorts/<id> URL      -> never renders, you land on the search panel
 *   visit a channel               -> Videos/Playlists tabs, no Shorts tab
 *   open a Watch Later playlist   -> playlist panel still works
 *   play a normally ad-heavy video-> no pre-roll, no mid-roll, no overlay ad
 *
 * ABOUT THE AD BLOCKING:
 *   YouTube ads cannot be blocked by URL. The ad video streams from the same
 *   googlevideo.com hosts as the video you asked for, which is why DNS blockers,
 *   content blockers and filter lists all fail on YouTube. This removes the ad
 *   SCHEDULE from YouTube's own JSON before the player reads it, so there is no
 *   break to play. See section 5b.
 *
 *   Expect this specific part to need occasional maintenance. YouTube actively
 *   works against ad blocking and renames these fields periodically. When ads
 *   come back, the fix is almost always adding a name to AD_KEYS. Set killAds
 *   false if it ever breaks playback and you need a working player immediately.
 *
 * TUNING: edit CONFIG below. Set DEBUG true to outline what would be removed
 * instead of removing it — useful with Safari's Web Inspector over USB
 * (Mac Safari -> Develop -> [iPhone] -> the YouTube tab), which is the only
 * real devtools you get on iOS.
 * ============================================================================
 */

(function () {
  'use strict';

  /* ==========================================================================
   * CONFIG
   * ======================================================================== */

  const CONFIG = {
    killShorts: true,           // every Shorts surface, everywhere
    killRecommendations: true,  // related list, endscreen, pause overlay, mixes
    neutralizeHome: true,       // replace the home feed with a search box
    killAutoplay: true,         // never roll into a video you did not choose
    killAds: true,              // video ads, banner ads, in-feed ads, overlays
    hideComments: true,         // the comment section on every video

    // Hide the mobile bottom toolbar (Home / Shorts / Subscriptions / You)
    // everywhere, not just on home. Note this is also the only tap route to
    // Subscriptions and your account on mobile — the top bar keeps search and
    // the avatar, but Subscriptions becomes URL-only. Set false to get it back.
    hideBottomBar: true,

    // Your words were "videos are only accessed through the native search
    // feature", which read literally forbids the Subscriptions feed too. But you
    // also said "or visiting a channel", implying channels are still browsed. So
    // the default treats ALGORITHMIC surfaces as the enemy and leaves
    // chronological, self-curated ones (subscriptions, your playlists) alone.
    // Set true for the literal reading.
    strictMode: false,

    // Outline instead of remove. Diagnostics only.
    debug: false,
  };

  const log = (...a) => CONFIG.debug && console.log('[yt-search-only]', ...a);

  /* ==========================================================================
   * ROUTES
   * ======================================================================== */

  const ROUTES = {
    // Hard-redirected. Includes the long-tail entry points: /source/<id>/shorts
    // is the "sound" page and /feed/sfv_audio_pivot is its feed. Both are real
    // and both are missed by a naive /shorts/ check.
    shorts: /^\/(shorts(\/|$)|source\/[^/]+\/shorts|feed\/sfv_audio_pivot)/,
    channelShorts: /^\/(@[^/]+|channel\/[^/]+|c\/[^/]+|user\/[^/]+)\/shorts(\/|$)/,

    // Neutralized in place: the page loads, the feed is stripped, a search panel
    // takes its slot. Deliberately not a redirect — redirects loop and pollute
    // history, and the native search bar in the header stays usable this way.
    home: /^\/?$/,
    explore: /^\/(feed\/(trending|explore|what_to_watch|storefront)|gaming)(\/|$)/,

    subscriptions: /^\/feed\/subscriptions(\/|$)/, // only when strictMode

    // Checked FIRST, always allowed. A bug in any pattern below can never break
    // search or playback.
    neverTouch: /^\/(results|watch|playlist|embed|live_chat|api|youtubei|s\/|signin|logout|account|premium|paid_memberships|upload|redirect)(\/|$|\?)/,
  };

  const SAFE_LANDING = '/';

  /* ==========================================================================
   * SELECTORS
   *
   * Two mechanisms, deliberately redundant:
   *   1. Named selectors  — fast and precise, but rot when YouTube renames.
   *   2. An href sweep    — finds Shorts by URL and walks up to the enclosing
   *                         card. Slower, imprecise, survives renames.
   * When a name rots the sweep still catches the Short. That is the point.
   *
   * Concrete example of rot: YouTube migrated the watch-page related list off
   * compactVideoRenderer onto lockupViewModel. A live watch payload had 20
   * lockupViewModel and 0 compactVideoRenderer, so every rule targeting the old
   * item type now catches nothing. Hence container-level targeting below.
   * ======================================================================== */

  const SHORTS_SELECTORS = [
    // shelves
    'ytd-reel-shelf-renderer',
    'ytm-reel-shelf-renderer',
    'ytd-rich-shelf-renderer[is-shorts]',
    'ytm-rich-shelf-renderer[is-shorts]',
    'grid-shelf-view-model',
    // individual lockups. The ytm- prefix is used on DESKTOP www for these too.
    // Do not "correct" them to ytd-.
    'ytm-shorts-lockup-view-model',
    'ytm-shorts-lockup-view-model-v2',
    'ytd-reel-item-renderer',
    'ytm-reel-item-renderer',
    // the standalone Shorts player, if we ever land on one
    'ytd-shorts',
    'ytm-shorts',
    'reel-video-in-sequence-renderer',
    // Shorts wearing a regular-video costume: served as a normal videoRenderer
    // but carrying a SHORTS thumbnail badge. Detect by badge + endpoint, never
    // by duration — YouTube has raised the Shorts length ceiling more than once
    // and a legitimate 45-second video is not a Short.
    'ytd-video-renderer:has([overlay-style="SHORTS"])',
    'ytd-rich-item-renderer:has([overlay-style="SHORTS"])',
    'ytd-grid-video-renderer:has([overlay-style="SHORTS"])',
    'ytm-video-with-context-renderer:has([data-style="SHORTS"])',
    // navigation entry points
    'ytd-guide-entry-renderer:has(a[href^="/shorts"])',
    'ytd-mini-guide-entry-renderer:has(a[href^="/shorts"])',
    'ytm-pivot-bar-item-renderer:has(.pivot-shorts)',
    // The mobile Shorts tab is NOT an anchor — it renders as
    // <div class="pivot-bar-item-tab ..." role="tab"> with targetId "shorts",
    // so the href-based rules below never matched it.
    'ytm-pivot-bar-item-renderer:has(.pivot-bar-item-tab.shorts)',
    'ytm-pivot-bar-item-renderer:has(a[href^="/shorts"])',
    'tp-yt-paper-tab:has(a[href$="/shorts"])',
    'yt-tab-shape:has(a[href$="/shorts"])',
    'yt-tab-shape[tab-title="Shorts" i]',
    // the notification bell — nearly always forgotten, links straight out
    'ytd-notification-renderer:has(a[href*="/shorts/"])',
    // search chip that re-queries as a Shorts filter
    'ytd-chip-cloud-chip-renderer:has(a[href^="/shorts"])',
    'ytm-chip-cloud-chip-renderer[aria-label="Shorts" i]',
  ];

  const RECOMMENDATION_SELECTORS = [
    // Containers first — schema-independent, survives the item-type migration.
    '#related',
    // #secondary also hosts the playlist panel when watching from a playlist or
    // Watch Later. Removing it wholesale would break navigating a playlist you
    // assembled yourself, which is not a recommendation surface.
    '#secondary:not(:has(ytd-playlist-panel-renderer))',
    'ytd-watch-next-secondary-results-renderer',
    'ytm-watch-next-secondary-results-renderer',
    'ytm-item-section-renderer[section-identifier="related-items"]',
    // Item-level, second layer. The lockup rule is scoped to #related on
    // purpose: yt-lockup-view-model is generic and an unscoped rule hits search.
    '#related yt-lockup-view-model',
    // Compact video items are scoped to the WATCH page. On mobile the very same
    // ytm-compact-video-renderer is what CHANNEL pages list their videos with, so
    // the old unscoped rule left every channel opened from search empty.
    'ytd-watch-flexy ytd-compact-video-renderer',
    'ytm-single-column-watch-next-results-renderer ytm-compact-video-renderer',
    'ytm-watch ytm-compact-video-renderer',
    'ytd-watch-flexy ytd-compact-movie-renderer',
    // Mixes / radio: algorithmic infinite playlists.
    'ytd-compact-radio-renderer',
    'ytm-compact-radio-renderer',
    'ytd-radio-renderer',
    'ytm-radio-renderer',
    'ytd-rich-item-renderer:has(a[href*="start_radio=1"])',
    // In-player suggestion surfaces.
    '.ytp-endscreen-content',
    '.html5-endscreen',
    '.ytp-autonav-endscreen',
    '.ytp-fullscreen-grid-stills-container',
    'ytd-endscreen-watch-next-renderer',
    'ytd-endscreen-playlist-renderer',
    '.ytp-ce-element',
    '.ytp-ce-covering-overlay',
    '.ytp-cards-teaser',
    '.ytp-pause-overlay',
    '.ytp-pause-overlay-container',
    '.ytp-suggestion-set',
    '.ytp-videowall-still',
    '.ytp-autonav-endscreen-upnext-container',
    // The branded watermark is a channel link — a transitive route back to a
    // channel page and its Shorts shelf, not merely a cosmetic annoyance.
    '.iv-branding',
    '.ytp-button.branding-img-container',
    'ytd-feed-nudge-renderer',
    'ytm-feed-nudge-renderer',
  ];

  /*
   * Home-feed containers. These are SEPARATE from RECOMMENDATION_SELECTORS and
   * only ever applied when the current route is the home/explore feed.
   *
   * Two reasons, both learned the hard way:
   *
   * 1. ytd-rich-grid-renderer is ALSO what /feed/subscriptions is built from.
   *    Hiding it globally blanks the subscriptions feed, which this design
   *    deliberately keeps working (it is chronological and self-curated, not an
   *    algorithmic recommendation).
   *
   * 2. The obvious scoping trick — ytm-single-column-browse-results-renderer
   *    [page-subtype="home"] — DOES NOT WORK. The served mobile element carries
   *    no attributes at all: it is literally
   *    <ytm-single-column-browse-results-renderer>, and the string
   *    "page-subtype" appears nowhere in the mobile home payload. Scoping by
   *    route instead of by attribute is what actually works, and it works on
   *    both mobile and desktop.
   */
  const HOME_SELECTORS = [
    'ytm-single-column-browse-results-renderer',
    'ytd-two-column-browse-results-renderer',
    'ytd-rich-grid-renderer',
    'ytd-rich-section-renderer',
    'ytm-rich-grid-renderer',
    'ytm-rich-section-renderer',
    //
    // DO NOT ADD ytm-item-section-renderer HERE. It broke search completely.
    //
    // Checked against live payloads: mobile SEARCH is built from
    // itemSectionRenderer x2 wrapping videoWithContextRenderer x20 — the
    // results themselves — while mobile HOME contains ZERO of them (home is
    // singleColumnBrowseResultsRenderer + richGridRenderer). So listing it here
    // buys nothing on home and hides every search result the moment the route
    // gate is anything but exact.
    //
    // topic chip rails at the top of the feed
    '#chips-wrapper',
    'ytd-feed-filter-chip-bar-renderer',
    'ytm-feed-filter-chip-bar-renderer',
    'yt-chip-cloud-renderer',
  ];

  /*
   * Persistent page chrome to hide on the home route only: the bottom toolbar,
   * the top logo, and the top search icon. Our replacement panel supplies its
   * own search box, so none of it earns its space on home.
   *
   * CRITICAL: these are CSS-HIDDEN ONLY and must never be added to a sweep.
   *
   * YouTube is a single-page app and this chrome is created once, then reused
   * for the whole session. Removing it on home would take it away permanently —
   * navigate to a video afterwards and the header, with the search button in
   * it, would simply not be there any more. Hiding is reversible the instant
   * the route attribute changes; removal is not.
   */
  /*
   * The mobile bottom toolbar, hidden on every route (see CONFIG.hideBottomBar).
   *
   * Kept separate from HOME_CHROME because it is NOT route-gated: the top bar
   * is only hidden on home, where our panel replaces it, but the bottom bar is
   * Home / Shorts / Subscriptions / You — nothing there leads anywhere this
   * extension wants you to go, on any page.
   *
   * CSS-only, never swept. Same reasoning as HOME_CHROME: this chrome is built
   * once and reused for the whole SPA session, so detaching it would remove it
   * permanently rather than only on the routes we intend.
   */
  /*
   * Comments, everywhere.
   *
   * Element names taken from live watch payloads rather than guessed: mobile
   * ships commentsEntryPointTeaserViewModel and commentTeaserCarouselItemViewModel
   * (the teaser row on the watch page), desktop ships commentsHeaderRenderer,
   * and on BOTH the section itself lives in an engagement panel identified as
   * "engagement-panel-comments-section".
   *
   * The two attribute rules are deliberately keyed on that exact identifier.
   * The same panel machinery hosts "engagement-panel-structured-description",
   * which is the video description and must survive — so a rule matching
   * engagement panels generally would take the description with it.
   *
   * View-model elements are inconsistent about the ytm- prefix (grid-shelf-view-model
   * has none, ytm-shorts-lockup-view-model does), so both spellings are listed.
   */
  const COMMENT_SELECTORS = [
    // desktop
    'ytd-comments',
    '#comments',
    'ytd-comments-entry-point-header-renderer',
    'ytd-comment-thread-renderer',
    'ytd-comments-header-renderer',
    // mobile
    'ytm-comment-section-renderer',
    'ytm-comments-entry-point-header-renderer',
    'comments-entry-point-teaser-view-model',
    'ytm-comments-entry-point-teaser-view-model',
    'comment-teaser-carousel-item-view-model',
    'ytm-comment-teaser-carousel-item-view-model',
    '.comments-entry-point-teaser',
    //
    // The clickable "Comments 3.3K" row on mobile. Confirmed from the live
    // payload: it is NOT a comments entry-point renderer, it is the video
    // metadata carousel —
    //   videoMetadataCarouselViewModel
    //     carouselTitles: [ carouselTitleViewModel {title:"Comments",
    //                       subtitle:"2.4M", teaserType:WATCH_UI_TEASER_TYPE_COMMENT} ]
    //     carouselItems:  [ commentTeaserCarouselItemViewModel -> onTap ->
    //                       showEngagementPanelEndpoint engagement-panel-comments-section ]
    // The title is a SIBLING of the item, not a descendant, which is why hiding
    // the teaser left the row behind.
    //
    // Scoped with :has() to carousels that actually contain a comment teaser,
    // rather than hiding every metadata carousel. Note :has() matches on DOM
    // structure, so it still works even though the teaser is already
    // display:none from the rule above.
    //
    // ASSUMPTION, stated so it is easy to revisit: on the page inspected this
    // carousel held exactly one title and one item, both comments. If a video
    // ever ships a carousel mixing comments WITH something worth keeping, swap
    // these two rules for the descendant form, which hides only the title row:
    //   video-metadata-carousel-view-model:has(comment-teaser-carousel-item-view-model) carousel-title-view-model
    //
    'video-metadata-carousel-view-model:has(comment-teaser-carousel-item-view-model)',
    'video-metadata-carousel-view-model:has(ytm-comment-teaser-carousel-item-view-model)',
    'ytm-video-metadata-carousel-view-model:has(comment-teaser-carousel-item-view-model)',
    'ytm-video-metadata-carousel-view-model:has(ytm-comment-teaser-carousel-item-view-model)',
    // Accessibility-text fallback, from rightChevronA11yText "Show comments".
    // Scoped to the carousel so it cannot match unrelated controls.
    'video-metadata-carousel-view-model:has([aria-label*="Show comments" i])',
    'ytm-video-metadata-carousel-view-model:has([aria-label*="Show comments" i])',
    // And the title element itself, for the case where the carousel tag differs
    // from both spellings above but the title is still reachable.
    'carousel-title-view-model:has([aria-label*="Show comments" i])',
    // Unscoped, because the carousel's own tag name could not be confirmed from
    // a real rendered DOM (WKWebView will not run headless in this sandbox, and
    // curl only returns the pre-render shell). "Show comments" comes straight
    // from rightChevronA11yText and is distinctive enough to stand alone.
    '[aria-label*="Show comments" i]',
    '[aria-label="Comments" i]',
    // the engagement panel that hosts the section, both platforms. Keyed on the
    // comments identifier only — never the panel element itself.
    '[target-id="engagement-panel-comments-section"]',
    '[panel-identifier="engagement-panel-comments-section"]',
    '[data-panel-identifier="engagement-panel-comments-section"]',
  ];

  const ALWAYS_HIDDEN_CHROME = [
    'ytm-pivot-bar-renderer',
    '.pivot-bar',
    '#pivot-bar',
  ];

  const HOME_CHROME = [
    // mobile
    'ytm-mobile-topbar-renderer',    // top bar: logo + search icon
    'ytm-header',
    '#header-bar',
    // desktop equivalents
    'ytd-masthead',
    '#masthead-container',
    '#guide',
    'tp-yt-app-drawer#guide',
  ];

  /*
   * Ad surfaces. DOM removal only — the actual video-ad suppression happens in
   * section 5b, by pruning YouTube's JSON before the player schedules a break.
   *
   * Written from the documented techniques rather than copied from an existing
   * blocker: uBlock Origin is GPLv3, and lifting its code would put this whole
   * file under the GPL.
   */
  const AD_SELECTORS = [
    // in-feed and sidebar ads
    'ytd-promoted-sparkles-web-renderer',
    'ytd-promoted-video-renderer',
    'ytd-display-ad-renderer',
    'ytd-ad-slot-renderer',
    'ytd-in-feed-ad-layout-renderer',
    'ytd-banner-promo-renderer',
    'ytd-statement-banner-renderer',
    'ytd-companion-slot-renderer',
    'ytd-action-companion-ad-renderer',
    'ytm-promoted-sparkles-web-renderer',
    'ytm-promoted-video-renderer',
    'ytm-companion-slot',
    'ytm-ad-slot-renderer',
    '#masthead-ad',
    '#player-ads',
    // in-player ad chrome
    '.video-ads',
    '.ytp-ad-module',
    '.ytp-ad-overlay-container',
    '.ytp-ad-overlay-slot',
    '.ytp-ad-image-overlay',
    '.ytp-ad-text-overlay',
    // merch / ticket / product shelves are paid placements, not content
    'ytd-merch-shelf-renderer',
    'ytd-ticket-shelf-renderer',
    'ytm-merch-shelf-renderer',
    '.ytp-suggested-action',
    // the "ad blockers violate YouTube's Terms of Service" interstitial
    'ytd-enforcement-message-view-model',
    'tp-yt-paper-dialog:has(ytd-enforcement-message-view-model)',
  ];

      /* ==========================================================================
   * 1. PRE-PAINT CSS
   *
   * Injected at document-start, before YouTube's own stylesheets, so nothing is
   * ever painted. The DOM purge below runs a beat later; without this, anything
   * created between first paint and the first MutationObserver callback would
   * briefly flash. CSS wins that race; JS stops the machinery behind it.
   *
   * display:none rather than visibility:hidden — the latter preserves layout and
   * leaves Short-shaped holes in the page.
   * ======================================================================== */

  function injectCSS() {
    /*
     * Route the stylesheet through the SAME validator the JS used.
     *
     * This matters far more than it looks. A comma-joined CSS selector list is
     * all-or-nothing: if any ONE of the ~26 Shorts selectors is unparseable in
     * this WebKit, the entire rule is discarded and every Shorts selector stops
     * working — silently, with no error anywhere. Previously only the JS sweep
     * validated selectors, so the stylesheet was the unvalidated half doing
     * nearly all of the actual work.
     */
    if (!compiled) compileSelectors();
    const shortsRules = compiled.shorts;
    const recRules = compiled.recs;
    const adRules = compiled.ads;

    const css = `
      ${CONFIG.killShorts ? `${shortsRules} { display: none !important; }` : ''}

      ${CONFIG.killAds ? `${adRules} { display: none !important; }` : ''}

      ${CONFIG.hideComments ? `
      /* Comments, all videos. Keyed on the comments panel identifier so the
         video description panel, which uses the same machinery, survives. */
      ${compiled.comments} { display: none !important; }
      ` : ''}

      ${CONFIG.hideBottomBar ? `
      /* Bottom toolbar, every route. Not gated on data-yso-route. */
      ${compiled.alwaysChrome} { display: none !important; }

      /* Mobile YouTube reserves space at the bottom for the toolbar. With the
         bar gone that becomes dead space under the content, so reclaim it. */
      body { padding-bottom: 0 !important; }
      ytm-app { padding-bottom: 0 !important; }
      ` : ''}

      ${CONFIG.killShorts ? `
      /* Rename-resilient: any card linking to a Short. Native CSS :has(),
         supported since Safari 15.4, so this is ordinary CSS here. */
      ytd-rich-item-renderer:has(a[href*="/shorts/"]),
      ytd-video-renderer:has(a[href*="/shorts/"]),
      ytd-grid-video-renderer:has(a[href*="/shorts/"]),
      ytd-compact-video-renderer:has(a[href*="/shorts/"]),
      ytm-rich-item-renderer:has(a[href*="/shorts/"]),
      ytm-video-with-context-renderer:has(a[href*="/shorts/"]),
      ytm-compact-video-renderer:has(a[href*="/shorts/"]),
      ytm-media-item:has(a[href*="/shorts/"]),
      yt-lockup-view-model:has(a[href*="/shorts/"]),
      ytd-rich-grid-row:has(a[href*="/shorts/"]),
      ytd-playlist-video-renderer:has(a[href*="/shorts/"]),
      ytd-shelf-renderer:has(a[href*="/shorts/"]),
      ytm-shelf-renderer:has(a[href*="/shorts/"]),
      /* A shelf whose header links to Shorts. Scoped with :has() so a section
         containing real results is never hit. */
      /* NOTE: no *-item-section-renderer:has(...reel-shelf...) rule here.
         Mobile SEARCH *is* itemSectionRenderer, so if such a rule ever matched
         it would hide the entire results list. Same footgun on desktop, where
         reel shelves are direct children of #contents. */
      ytd-shelf-renderer:has(a[href^="/shorts"]),
      ytm-shelf-renderer:has(a[href^="/shorts"]) { display: none !important; }
      ` : ''}

      ${CONFIG.killRecommendations ? `${recRules} { display: none !important; }` : ''}

      ${CONFIG.killRecommendations ? `
      /* Reclaim the space the related column occupied, so the player and
         comments are not squeezed into a narrow left column. */
      ytd-watch-flexy[flexy] #secondary:not(:has(ytd-playlist-panel-renderer)) { display: none !important; }
      ytd-watch-flexy #primary { max-width: none !important; }
      ` : ''}

      ${CONFIG.neutralizeHome ? `
      /* Gated on the ROUTE, not on a page-subtype attribute — the mobile
         browse-results element carries no attributes at all, so an attribute
         selector matches nothing there. data-yso-route is set by evaluate()
         at document-start, before first paint. The .yso-panel exemption keeps
         our own replacement panel visible inside a hidden container. */
      html[data-yso-route="neutralize"] :is(${compiled.home}):not(:has(.yso-panel)) {
        display: none !important;
      }

      /* Persistent chrome — hidden on home, never removed. See HOME_CHROME. */
      html[data-yso-route="neutralize"] :is(${compiled.homeChrome}) {
        display: none !important;
      }

      /* With the top bar gone the panel sits too high; give it back the space. */
      html[data-yso-route="neutralize"] .yso-panel { margin-top: 18vh; }
      ` : ''}

      /* The replacement search panel. */
      .yso-panel {
        max-width: 640px; margin: 12vh auto 0; padding: 0 24px;
        font-family: "Roboto", -apple-system, BlinkMacSystemFont, sans-serif;
        text-align: center;
      }
      .yso-panel h1 {
        font-size: 20px; font-weight: 500; margin: 0 0 4px;
        color: var(--yt-spec-text-primary, #0f0f0f);
      }
      .yso-panel p {
        font-size: 14px; margin: 0 0 24px;
        color: var(--yt-spec-text-secondary, #606060);
      }
      .yso-panel form { display: flex; gap: 8px; }
      .yso-panel input {
        flex: 1;
        /* 16px specifically: anything smaller makes iOS Safari zoom on focus. */
        font-size: 16px; padding: 12px 16px; border-radius: 24px;
        border: 1px solid var(--yt-spec-10-percent-layer, #ccc);
        background: var(--yt-spec-base-background, #fff);
        color: var(--yt-spec-text-primary, #0f0f0f);
      }
      .yso-panel button {
        font-size: 15px; padding: 12px 20px; border-radius: 24px; border: none;
        background: var(--yt-spec-text-primary, #0f0f0f);
        color: var(--yt-spec-base-background, #fff);
      }

      ${CONFIG.debug ? `
      [data-yso-would-remove] {
        outline: 3px solid #f0f !important;
        opacity: .45 !important;
      }` : ''}
    `;

    const style = document.createElement('style');
    style.id = 'yso-style';
    style.textContent = css;
    // document.head does not exist yet at document-start; documentElement does.
    (document.head || document.documentElement).appendChild(style);
  }

  /* ==========================================================================
   * 2. URL GUARD
   * ======================================================================== */

  function classify(pathname) {
    // Allowed surfaces checked first, so a bug below can never break search.
    if (ROUTES.neverTouch.test(pathname)) return 'allow';
    if (CONFIG.killShorts && (ROUTES.shorts.test(pathname) || ROUTES.channelShorts.test(pathname))) {
      return 'redirect';
    }
    if (CONFIG.neutralizeHome && (ROUTES.home.test(pathname) || ROUTES.explore.test(pathname))) {
      return 'neutralize';
    }
    if (CONFIG.strictMode && ROUTES.subscriptions.test(pathname)) return 'neutralize';
    return 'allow';
  }

  /**
   * Leave a Shorts URL without rendering it.
   *
   * Hiding the document first is what makes this acceptable without a network
   * layer: the bytes arrived, but nothing is painted before we navigate away.
   * location.replace, never assignment — a Short must not become a history
   * entry or the back button walks you straight into it.
   */
  function redirectAway() {
    log('redirecting away from', location.pathname);
    try {
      document.documentElement.style.setProperty('display', 'none', 'important');
    } catch (_) {}
    location.replace(SAFE_LANDING);
  }

  /**
   * Strip Mix / radio params. `watch?v=X&list=RD...&start_radio=1` is an
   * algorithmic infinite playlist — a recommendation surface wearing a playlist
   * costume. Stripping the params leaves the chosen video playing and kills only
   * the queue behind it. Your own playlists (PL...), Watch Later (WL) and Liked
   * (LL) are untouched.
   */
  function stripMixParams() {
    if (!CONFIG.killRecommendations) return;
    if (!/^\/watch/.test(location.pathname)) return;
    let url;
    try { url = new URL(location.href); } catch (_) { return; }

    const list = url.searchParams.get('list') || '';
    if (!/^RD/.test(list) && url.searchParams.get('start_radio') !== '1') return;

    ['list', 'start_radio', 'index', 'pp'].forEach((p) => url.searchParams.delete(p));
    try {
      history.replaceState(history.state, '', url.pathname + url.search + url.hash);
      log('stripped mix params');
    } catch (_) {}
  }

  let disposition = 'allow';

  function evaluate() {
    try {
      disposition = classify(location.pathname);
    } catch (err) {
      console.warn('[yt-search-only] route classification failed', err);
      return;
    }
    if (disposition === 'redirect') { redirectAway(); return; }

    // Drives the route-gated CSS above. Must be set before first paint, and
    // re-set on every SPA navigation since the document is never reloaded.
    try {
      document.documentElement.setAttribute('data-yso-route', disposition);
    } catch (_) {}

    stripMixParams();
  }

  /* ==========================================================================
   * 3. DOM PURGE
   * ======================================================================== */

  let removed = 0;
  let passes = 0;

  /* ==========================================================================
   * On-screen diagnostics (CONFIG.debug only)
   * ======================================================================== */

  /** Debug-only: how many elements the stylesheet is currently hiding. */
  function countSuppressed(root) {
    if (!compiled) compileSelectors();
    const q = [compiled.shorts, compiled.recs, compiled.ads].filter(Boolean).join(',');
    if (!q) return 0;
    try {
      removed = root.querySelectorAll(q).length;
    } catch (_) {
      removed = 0;
    }
    return removed;
  }

  const VERSION = '1.6.0';
  let dbgEl = null;

  function ensureDebugPanel() {
    if (!CONFIG.debug || dbgEl || !document.body) return;
    dbgEl = document.createElement('pre');
    dbgEl.id = 'yso-debug';
    dbgEl.setAttribute('style', [
      'position:fixed', 'left:4px', 'bottom:4px', 'z-index:2147483647',
      'margin:0', 'padding:6px 8px', 'max-width:92vw',
      'font:11px/1.35 ui-monospace,Menlo,monospace',
      'white-space:pre-wrap', 'color:#0f0', 'background:rgba(0,0,0,.85)',
      'border:1px solid #0f0', 'border-radius:6px', 'pointer-events:auto',
    ].join(';'));
    // Tap to dismiss, so it can never sit on top of something you need.
    dbgEl.addEventListener('click', () => dbgEl.remove());
    document.body.appendChild(dbgEl);
  }

  function updateDebugPanel(route) {
    if (!CONFIG.debug) return;
    ensureDebugPanel();
    if (!dbgEl || !dbgEl.isConnected) return;

    const ctx = (typeof unsafeWindow === 'undefined') ? 'page?' : 'content';
    const searchInput = document.querySelector(
      'input[name="search_query"], ytm-searchbox, #search-input, ytd-searchbox'
    );
    const results = document.querySelectorAll(
      'ytm-video-with-context-renderer, ytd-video-renderer'
    ).length;

    dbgEl.textContent =
      `yso v${VERSION}  ctx:${ctx}  passes:${passes}\n` +
      `path: ${location.pathname}\n` +
      `route: ${route}   html[data-yso-route]=${document.documentElement.getAttribute('data-yso-route')}\n` +
      `search box: ${searchInput ? 'present' : 'MISSING'}   result items: ${results}\n` +
      `hidden by css: ${removed}\n` +
      `comments row: ${lastCommentsEntry || '(not found)'}\n` +
      `(tap to dismiss)`;
  }

  /*
   * Selector lists are compiled ONCE into a single comma-joined query.
   *
   * The previous version ran one querySelectorAll per selector — about ninety
   * full document walks per pass. That is fine on a short page and ruinous on
   * an infinite-scrolling results page, where the MutationObserver fires
   * continuously against a DOM that keeps growing. The main thread saturates
   * and the page stops responding to taps, which is indistinguishable from
   * "search is broken".
   *
   * Compiling also lets us drop selectors this engine cannot parse. That
   * matters more once they are joined: in a comma-joined query a single
   * unsupported selector invalidates the ENTIRE query, so one bad entry would
   * silently disable every rule in the list.
   */
  let compiled = null;

  function compileSelectors() {
    const check = (list) => {
      const valid = [];
      for (const sel of list) {
        try {
          document.querySelector(sel);
          valid.push(sel);
        } catch (_) {
          console.warn('[yt-search-only] dropped unsupported selector:', sel);
        }
      }
      return valid.join(',');
    };
    compiled = {
      shorts: check(SHORTS_SELECTORS),
      recs: check(RECOMMENDATION_SELECTORS),
      ads: check(AD_SELECTORS),
      home: check(HOME_SELECTORS),
      comments: check(COMMENT_SELECTORS),
      homeChrome: check(HOME_CHROME),
      alwaysChrome: check(ALWAYS_HIDDEN_CHROME),
    };
  }

  /* ==========================================================================
   * 4. HOME REPLACEMENT PANEL
   * ======================================================================== */

  function injectPanel() {
    if (document.querySelector('.yso-panel')) return;
    const mount =
      document.querySelector('ytd-browse[page-subtype="home"] #contents') ||
      document.querySelector('ytm-browse') ||
      document.querySelector('ytd-browse') ||
      document.querySelector('#page-manager') ||
      document.body;
    if (!mount) return;

    const panel = document.createElement('div');
    panel.className = 'yso-panel';

    const form = document.createElement('form');
    form.setAttribute('role', 'search');
    const input = document.createElement('input');
    input.type = 'search';
    input.placeholder = 'Search YouTube';
    input.setAttribute('autocomplete', 'off');
    const btn = document.createElement('button');
    btn.type = 'submit';
    btn.textContent = 'Search';
    form.append(input, btn);

    form.addEventListener('submit', (ev) => {
      ev.preventDefault();
      const q = input.value.trim();
      if (q) location.href = '/results?search_query=' + encodeURIComponent(q);
    });

    panel.append(form);   // just the box and the button — no title, no blurb
    mount.prepend(panel);
  }

  function removePanel() {
    document.querySelector('.yso-panel')?.remove();
  }

  /* ==========================================================================
   * 5. AUTOPLAY
   *
   * Three overlapping mechanisms, because none is individually reliable across
   * YouTube updates. CSS cannot stop playback at all — this is the one part of
   * the requirement that genuinely needs JavaScript.
   * ======================================================================== */

  function killAutoplay() {
    if (!CONFIG.killAutoplay) return;

    // (a) The player API. Only reachable because of @inject-into page.
    const player = document.getElementById('movie_player')
      || document.querySelector('.html5-video-player');
    if (player && typeof player.setAutonavState === 'function') {
      try { player.setAutonavState(1); } catch (_) {} // 1 = disabled
    }

    // (b) YouTube's own toggle. Two spellings for mobile: the first is from
    // today's shipping mobile player code, the second from a maintained
    // extension. Both are one querySelector, so try both.
    const toggle = document.querySelector(
      '.ytp-autonav-toggle-button[aria-checked="true"], ' +
      'player-autonav-toggle button[aria-pressed="true"], ' +
      '.ytm-autonav-toggle-button-container[aria-pressed="true"], ' +
      'button[aria-label*="Autoplay" i][aria-pressed="true"]'
    );
    if (toggle) { toggle.click(); log('autoplay toggle clicked off'); }

    // (c) Hard stop at end of video. YouTube may still navigate, but nothing
    // new starts playing on its own.
    const video = document.querySelector('video');
    if (video && !video.dataset.ysoHooked) {
      video.dataset.ysoHooked = '1';
      video.addEventListener('ended', () => {
        if (CONFIG.killAutoplay) { try { video.pause(); } catch (_) {} }
      });
    }
  }

  /* ==========================================================================
   * 5a. COMMENTS ENTRY ROW — text-based fallback
   *
   * The clickable "Comments 3.3K" row survived three attempts at a CSS rule
   * because its element name could not be established: YouTube renders it
   * client-side, curl returns only the pre-render shell, and view-model names
   * in the payload do not reliably become custom-element tags (many render as
   * plain divs). So this stops trying to name it and identifies it the one way
   * that is stable — by its visible text.
   *
   * Deliberately narrow, because this is the only remaining code that writes to
   * a YouTube-owned node and DOM writes are what caused the search bug:
   *   - watch pages only
   *   - stops at the smallest ancestor that still looks like a row (< 60
   *     descendants), so it cannot swallow the description or the player
   *   - never crosses an element containing the video
   *   - re-applies every pass instead of marking, because incremental-dom may
   *     wipe an inline style it owns and a marker would stop us restoring it
   * ======================================================================== */

  const COMMENT_LABELS = ['Comments', 'Commentaires', 'Kommentare', 'Comentarios', 'Commenti'];

  let lastCommentsEntry = '';

  function hideCommentsEntry() {
    if (!CONFIG.hideComments) return;
    if (!/^\/watch/.test(location.pathname)) return;

    const xp = COMMENT_LABELS
      .map((l) => `normalize-space(text())="${l}"`)
      .join(' or ');

    let snap;
    try {
      snap = document.evaluate(
        `//*[${xp}]`, document, null, XPathResult.ORDERED_NODE_SNAPSHOT_TYPE, null
      );
    } catch (_) {
      return;
    }

    for (let i = 0; i < snap.snapshotLength; i++) {
      let node = snap.snapshotItem(i);
      let row = null;

      // Climb to the largest ancestor that is still row-sized.
      for (let d = 0; d < 5 && node && node !== document.body; d++) {
        let count;
        try { count = node.querySelectorAll('*').length; } catch (_) { break; }
        if (count > 60) break;                                  // past the row
        if (node.querySelector('video, .html5-video-player')) break;  // never the player
        row = node;
        node = node.parentElement;
      }

      if (!row || row === document.body || row === document.documentElement) continue;

      if (CONFIG.debug) {
        lastCommentsEntry =
          row.tagName.toLowerCase() +
          (row.className && typeof row.className === 'string'
            ? '.' + row.className.trim().split(/\s+/).slice(0, 2).join('.')
            : '');
        continue; // debug mode must not mutate
      }

      if (row.style.display !== 'none') {
        row.style.setProperty('display', 'none', 'important');
      }
    }
  }

  /* ==========================================================================
   * 5b. AD BLOCKING
   *
   * WHY THIS IS NOT A NETWORK RULE. YouTube's video ads are streamed from the
   * same googlevideo.com hosts as the video you asked for, so there is no
   * hostname or URL pattern that separates them. DNS blockers, content blockers
   * and filter lists all fail on YouTube for this reason. What DOES work is
   * removing the ad *schedule* from the JSON before the player reads it — the
   * player then has no break to play.
   *
   * Three layers, strongest first:
   *   (a) prune ad keys out of every JSON payload as it is parsed
   *   (b) prune the same keys out of /youtubei/v1/player responses
   *   (c) if an ad slips through anyway, seek past it and click skip
   *
   * SAFETY. All pruning is strictly SUBTRACTIVE — keys are deleted, never added
   * or rewritten — so a schema change degrades to "pruned nothing" rather than
   * corrupting playback. streamingData, which carries the actual video URLs, is
   * never touched. Every patch falls back to the untouched original on error.
   *
   * EXPECT THIS TO NEED MAINTENANCE. YouTube actively works against ad blocking
   * and changes these key names periodically. When ads reappear, the fix is
   * almost always adding a name to AD_KEYS below.
   * ======================================================================== */

  /*
   * Deliberately only the three keys that are pure ad SCHEDULE data, all three
   * confirmed present in a live watch payload. Each holds a list of breaks to
   * play; removing it leaves nothing to schedule.
   *
   * NOT included, on purpose: adParams, adBreakHeartbeatParams,
   * importantForAds. Those are fields the player itself reads, and deleting a
   * field the player dereferences risks a TypeError that breaks playback
   * outright — a much worse outcome than seeing an ad. If ads reappear, add a
   * name here one at a time and test playback after each.
   */
  const AD_KEYS = [
    'adPlacements',
    'adSlots',
    'playerAds',
  ];

  /** Subtractive-only recursive prune. Returns the same object it was given. */
  function pruneAds(node, depth) {
    depth = depth || 0;
    if (depth > 40 || node === null || typeof node !== 'object') return node;

    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i++) pruneAds(node[i], depth + 1);
      return node;
    }

    for (const k of Object.keys(node)) {
      if (AD_KEYS.includes(k)) {
        delete node[k];
        continue;
      }
      pruneAds(node[k], depth + 1);
    }
    return node;
  }

  function installAdPruning() {
    if (!CONFIG.killAds) return;

    // (a) JSON.parse. YouTube parses ytInitialPlayerResponse from a string
    // literal in the document, so this catches the initial page load — before
    // any network patch could possibly help.
    //
    // The cheap string test matters: JSON.parse is extremely hot, and walking
    // every parsed object would be a real performance cost on a phone. Only
    // payloads that mention an ad key get traversed at all.
    try {
      const nativeParse = JSON.parse;
      JSON.parse = function (text, reviver) {
        const data = nativeParse.call(this, text, reviver);
        try {
          if (typeof text === 'string' && AD_KEYS.some((k) => text.indexOf(k) !== -1)) {
            return pruneAds(data);
          }
        } catch (_) {
          /* fall through and return the unmodified parse */
        }
        return data;
      };
    } catch (err) {
      log('could not patch JSON.parse', err);
    }

    // (b) fetch, for the /youtubei/v1/player response that drives SPA
    // navigations (where no fresh document, and so no JSON.parse of the initial
    // payload, ever happens).
    try {
      const nativeFetch = window.fetch;
      if (typeof nativeFetch === 'function') {
        window.fetch = function (input, init) {
          const url = typeof input === 'string' ? input : (input && input.url) || '';
          const p = nativeFetch.apply(this, arguments);
          if (!CONFIG.killAds || url.indexOf('/youtubei/v1/player') === -1) return p;

          return p.then((res) => {
            const clone = res.clone();
            return clone.json()
              .then((data) => new Response(JSON.stringify(pruneAds(data)), {
                status: res.status,
                statusText: res.statusText,
                headers: res.headers,
              }))
              // Not JSON, or prune failed: hand back the untouched response.
              .catch(() => res);
          });
        };
      }
    } catch (err) {
      log('could not patch fetch', err);
    }
  }

  /**
   * (c) Last-resort skip, for an ad that was scheduled despite the pruning.
   *
   * Seeking to the end of an ad is what actually ends it; the skip button only
   * exists after a delay and only for skippable formats. Both are attempted.
   * Guarded by .ad-showing so this can never touch the real video.
   */
  function skipVideoAd() {
    if (!CONFIG.killAds) return;

    const player = document.querySelector('.html5-video-player');
    if (!player || !player.classList.contains('ad-showing')) return;

    const video = player.querySelector('video');
    if (video && Number.isFinite(video.duration) && video.duration > 0) {
      try {
        video.currentTime = video.duration;
        video.muted = true;
        log('seeked past an ad');
      } catch (_) {}
    }

    const skip = player.querySelector(
      '.ytp-ad-skip-button, .ytp-ad-skip-button-modern, ' +
      '.ytp-skip-ad-button, button[class*="skip-button"]'
    );
    if (skip) { skip.click(); log('clicked skip'); }
  }

  /**
   * Undo the anti-adblock interstitial's side effects. Removing the dialog
   * element is not enough: YouTube also locks page scrolling and blurs the
   * content behind it, and those persist after the dialog is gone.
   */
  function undoAdblockEnforcement() {
    if (!CONFIG.killAds) return;
    // Debug mode must mutate NOTHING, or "does it still break with debug on?"
    // is not a valid bisect.
    if (CONFIG.debug) return;
    const dialog = document.querySelector('ytd-enforcement-message-view-model');
    if (!dialog) return;

    dialog.closest('tp-yt-paper-dialog')?.remove();
    dialog.remove();
    document.querySelector('tp-yt-iron-overlay-backdrop')?.remove();
    document.body?.style.removeProperty('overflow');
    document.documentElement?.style.removeProperty('overflow');
    log('removed adblock enforcement dialog');
  }

  /* ==========================================================================
   * 6. SCHEDULING
   *
   * YouTube mutates the DOM constantly; querying the whole document on every
   * mutation visibly janks scrolling on a phone. Passes are coalesced to one per
   * animation frame and skipped entirely when the tab is hidden.
   * ======================================================================== */

  let scheduled = false;
  let lastPassAt = 0;

  /*
   * Minimum gap between full passes.
   *
   * YouTube's infinite scroll fires mutations in a near-continuous stream, and
   * coalescing to one pass per animation frame is not enough on a phone: that
   * is still up to 60 full document sweeps a second against a DOM that keeps
   * growing as more results load. 200ms is imperceptible for hiding content
   * that is already hidden by CSS, and it keeps the main thread free for
   * scrolling and tap handling.
   *
   * Navigation-driven passes bypass this via schedule(true) — those need to be
   * immediate, and they are rare.
   */
  const MIN_PASS_INTERVAL = 200;

  function pass() {
    scheduled = false;
    if (document.hidden) return;
    lastPassAt = (typeof performance !== 'undefined' ? performance.now() : 0);
    passes++;
    const root = document.body || document.documentElement;
    if (!root) return;

    const before = removed;
    // No DOM sweeping. The injected stylesheet emits the identical selector
    // strings these sweeps used, so they hid nothing CSS does not — while being
    // the only source of writes into YouTube-owned nodes. Those writes are what
    // desynchronise incremental-dom's cursor and abort the re-render on
    // /results -> /results. Counting is debug-only and touches nothing.
    if (CONFIG.debug) countSuppressed(root);
    killAutoplay();
    hideCommentsEntry();
    skipVideoAd();
    undoAdblockEnforcement();

    // Derive the route from the URL, never from a cached value.
    let route;
    try { route = classify(location.pathname); } catch (_) { route = 'allow'; }

    /*
     * Re-assert the CSS route gate on EVERY pass, not just in evaluate().
     *
     * This is the fix for "search works on the home page and nowhere else".
     * evaluate() only runs when a navigation detector fires. YouTube's own
     * search is an SPA navigation, so if no detector caught it the attribute
     * stayed at whatever the previous page set — typically "neutralize" from
     * home — and the home-hiding CSS went on applying to the search results
     * page. The panel's own search box was unaffected because it does a full
     * location.href load, which restarts the script with a correct route.
     *
     * Writing it here makes the gate self-healing within one animation frame of
     * any navigation, however that navigation happened and whether or not we
     * detected it. Setting an attribute to the value it already has is a no-op
     * in WebKit, so this costs nothing on the overwhelming majority of passes.
     */
    try {
      const el = document.documentElement;
      if (el && el.getAttribute('data-yso-route') !== route) {
        el.setAttribute('data-yso-route', route);
        log('route gate corrected to', route);
      }
    } catch (_) {}

    if (route === 'neutralize') injectPanel(); else removePanel();

    updateDebugPanel(route);
    if (removed !== before) log(`removed ${removed - before} node(s)`);
  }

  function schedule(force) {
    if (scheduled) return;
    scheduled = true;
    const now = (typeof performance !== 'undefined' ? performance.now() : 0);
    const wait = force ? 0 : Math.max(0, MIN_PASS_INTERVAL - (now - lastPassAt));
    setTimeout(() => requestAnimationFrame(pass), wait);
  }

  /*
   * YouTube reuses DOM aggressively across SPA navigations, so a single pass
   * after a route change often runs before the new content is in. A short burst
   * is far more reliable than one pass and cheaper than a permanent interval.
   */
  function burst() {
    let n = 0;
    const t = setInterval(() => { schedule(true); if (++n >= 8) clearInterval(t); }, 150);
  }

  /* ==========================================================================
   * 7. WIRING
   * ======================================================================== */

  // Ad pruning goes FIRST, before anything else. It patches JSON.parse, and
  // YouTube parses ytInitialPlayerResponse from an inline script in the
  // document — so if this does not win the race against that script, the ad
  // schedule is already read and the initial page load shows ads regardless of
  // what happens afterwards. @run-at document-start is what makes it winnable.
  installAdPruning();

  injectCSS();
  evaluate();

  // --- SPA navigation ------------------------------------------------------
  // Three overlapping mechanisms, because no single one is reliable. Safari has
  // no webNavigation.onHistoryStateUpdated, and YouTube is a pushState SPA, so
  // most navigations issue no network request at all.
  let lastHref = location.href;

  function onMaybeNavigated() {
    if (location.href === lastHref) return;
    lastHref = location.href;
    // Must never throw. This runs synchronously inside our history.pushState
    // wrapper, so an exception here would propagate out of pushState and into
    // YouTube's router mid-navigation — which looks to the user like the site
    // simply stopped responding to clicks (submitting a search does nothing,
    // tapping a video does nothing).
    try {
      evaluate();
      burst();
    } catch (err) {
      console.warn('[yt-search-only] navigation handler failed', err);
    }
  }

  // (a) YouTube's own events. Names differ desktop vs mobile and have changed
  // historically, so all known spellings are wired; unknown ones are inert.
  [
    'yt-navigate-start', 'yt-navigate-finish', 'yt-page-data-updated',
    'yt-page-type-changed', 'state-navigateend', 'state-navigatestart',
  ].forEach((e) => {
    // BOTH targets, deliberately. YouTube's mobile router dispatches every
    // state-navigate* event on WINDOW, and an event dispatched at window never
    // reaches a document listener — so the document-only registration this
    // replaced meant all six listeners were dead on m.youtube.com, leaving the
    // 750ms poll as the only working detector.
    window.addEventListener(e, onMaybeNavigated, true);
    document.addEventListener(e, onMaybeNavigated, true);
  });

  // (b) Back/forward.
  window.addEventListener('popstate', onMaybeNavigated, true);
  window.addEventListener('hashchange', onMaybeNavigated, true);

  // (c) Patch the history API. Running in page context means these are
  // YouTube's own functions, so its router cannot navigate without us seeing it.
  try {
    // Re-entrancy guard: pushState -> onMaybeNavigated -> evaluate ->
    // stripMixParams -> history.replaceState lands back in this wrapper,
    // synchronously, inside YouTube's own router. It terminated before, but
    // recursing through a third party's router mid-navigation is not something
    // to leave to luck.
    let inNavHandler = false;
    for (const m of ['pushState', 'replaceState']) {
      const original = history[m];
      history[m] = function () {
        const r = original.apply(this, arguments);
        if (!inNavHandler) {
          inNavHandler = true;
          try { onMaybeNavigated(); } finally { inNavHandler = false; }
        }
        return r;
      };
    }
  } catch (_) {
    // Some managers freeze history. The poll below covers it.
  }

  // (d) Backstop poll. Inelegant; nothing better exists on Safari. A string
  // compare every 750ms costs nothing measurable.
  setInterval(onMaybeNavigated, 750);

  // --- Kill Shorts links at the click, before YouTube's router sees them ----
  // Capture phase on the document wins the event before YouTube's delegated
  // handler, so the SPA transition never begins. This is what makes a stray
  // Shorts link the sweep has not yet removed still harmless.
  document.addEventListener('click', (ev) => {
    if (!CONFIG.killShorts) return;
    const a = ev.target?.closest?.('a[href]');
    if (!a) return;
    let path;
    try { path = new URL(a.href, location.origin).pathname; } catch (_) { return; }
    if (ROUTES.shorts.test(path) || ROUTES.channelShorts.test(path)) {
      ev.preventDefault();
      ev.stopImmediatePropagation();
      log('blocked click to', path);
    }
  }, true);

  // --- Observe the DOM -----------------------------------------------------
  const observer = new MutationObserver(schedule);

  function startObserving() {
    const target = document.body || document.documentElement;
    if (!target) return false;
    observer.observe(target, { childList: true, subtree: true });
    schedule();
    return true;
  }

  if (!startObserving()) {
    // body does not exist yet at document-start; wait for it.
    new MutationObserver((_, obs) => {
      if (startObserving()) obs.disconnect();
    }).observe(document.documentElement || document, { childList: true, subtree: true });
  }

  document.addEventListener('DOMContentLoaded', schedule);
  window.addEventListener('load', burst);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) schedule(); });

  log('active on', location.href);
})();
