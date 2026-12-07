/*
 * embed-dot-apps-ext.js: dot apps inside Google Meet and Zoom (today: Poll). One file, three parts:
 *
 *   1. MeetingBridge   one small API over the Meet add-ons SDK and the Zoom Apps SDK
 *   2. Sign-in panel   runs on /embed/<app>/<meet|zoom>/panel (dotAppsEmbedPanel.jsp sets NA_EMBED_CFG)
 *   3. Embed mode      runs on the poll page in a meeting (dotsApp.jsp sets NA_EMBED):
 *                      Share to stage, billing, copy link
 *
 * Parts 2 and 3 do nothing on pages that don't set their config, so the same file can be
 * loaded on both pages. The orchestrator changes are separate: orchestrator-patches.js.
 */



/* ====================================================================
 * 1. MeetingBridge
 * ==================================================================== */

/*
 * Part 1, MeetingBridge: one small API over the Google Meet add-ons SDK and the Zoom Apps SDK.
 *
 *   const bridge = await MeetingBridge.init({ platform: 'meet' | 'zoom', surface: 'panel' | 'stage',
 *                                             meetCloudProjectNumber: '1234567890' });
 *   const ctx = await bridge.getContext();      // { platform, meetingId, isHost, startingState }
 *   await bridge.shareToStage({ stageUrl, data });
 *   bridge.openExternal('https://newauth.io/link?code=K7QM');
 *   bridge.onStageChange(fn);                    // Zoom: collaborate started/ended/joined/left
 *
 * Nothing here talks to newauth's server; the panel and stage scripts do that.
 */
(function (global) {
    'use strict';

    // Script locations. Meet: from Google's quickstart (1.1.0). Zoom: Zoom's hosted SDK build.
    const MEET_SDK_URL = 'https://www.gstatic.com/meetjs/addons/1.1.0/meet.addons.js';
    const ZOOM_SDK_URL = 'https://appssdk.zoom.us/sdk.min.js';

    // Zoom only allows the calls listed here (they must also be enabled in the Marketplace app).
    const ZOOM_CAPABILITIES = [
        'getRunningContext', 'getMeetingContext', 'getUserContext', 'openUrl',
        'startCollaborate', 'endCollaborate', 'joinCollaborate', 'leaveCollaborate', 'onCollaborateChange',
        'sendAppInvitationToAllParticipants', 'showAppInvitationDialog',
        'authorize', 'onAuthorized', 'promptAuthorize'
    ];

    function base64url(bytes) {
        let s = '';
        bytes.forEach(b => { s += String.fromCharCode(b); });
        return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    }

    /** PKCE: a random verifier and its SHA-256 challenge. */
    async function pkcePair() {
        const verifier = base64url(crypto.getRandomValues(new Uint8Array(32)));
        const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
        return { verifier, challenge: base64url(new Uint8Array(digest)) };
    }

    function loadScript(src) {
        return new Promise((resolve, reject) => {
            if (document.querySelector('script[src="' + src + '"]')) return resolve();
            const s = document.createElement('script');
            s.src = src;
            s.async = true;
            s.onload = () => resolve();
            s.onerror = () => reject(new Error('Could not load ' + src));
            document.head.appendChild(s);
        });
    }

    // ── Google Meet ───────────────────────────────────────────────────────

    // Meet adds ?meet_sdk=… to the add-on's first URL, and its SDK reads it from the address bar.
    // Our own page links drop it, so remember it and put it back (without reloading) on later pages.
    function keepMeetSdkParam() {
        try {
            const url = new URL(global.location.href);
            const v = url.searchParams.get('meet_sdk');
            if (v) { sessionStorage.setItem('na_meet_sdk', v); return; }
            const saved = sessionStorage.getItem('na_meet_sdk');
            if (!saved) return;
            url.searchParams.set('meet_sdk', saved);
            global.history.replaceState(global.history.state, '', url.toString());
        } catch (e) { /* storage blocked: the SDK reports the missing parameter itself */ }
    }

    async function initMeet(opts) {
        keepMeetSdkParam();
        await loadScript(MEET_SDK_URL);
        const session = await global.meet.addon.createAddonSession({
            cloudProjectNumber: String(opts.meetCloudProjectNumber)
        });
        const client = opts.surface === 'stage'
            ? await session.createMainStageClient()
            : await session.createSidePanelClient();

        return {
            platform: 'meet',
            surface: opts.surface,

            async getContext() {
                let meetingId = null, startingState = null;
                try { meetingId = (await client.getMeetingInfo()).meetingId || null; } catch (e) { /* older SDK */ }
                try {
                    const st = await client.getActivityStartingState();
                    if (st && st.additionalData) startingState = JSON.parse(st.additionalData);
                } catch (e) { /* no activity yet */ }
                // Meet doesn't tell an add-on who the host is; the panel treats whoever opened it as host.
                return { platform: 'meet', meetingId, isHost: null, startingState };
            },

            /** Opens stageUrl on the main stage for the starter and offers it to everyone else. */
            async shareToStage({ stageUrl, data }) {
                await client.startActivity({
                    mainStageUrl: stageUrl,
                    additionalData: JSON.stringify(data || {})
                });
            },

            openExternal(url) {
                // Opens a normal browser tab (outside the meeting frame).
                global.open(url, '_blank', 'noopener');
            },

            onStageChange() { /* Meet has no equivalent event; the stage URL carries the state. */ }
        };
    }

    // ── Zoom ──────────────────────────────────────────────────────────────
    async function initZoom(opts) {
        await loadScript(ZOOM_SDK_URL);
        const zoomSdk = global.zoomSdk;
        await zoomSdk.config({ capabilities: ZOOM_CAPABILITIES });

        return {
            platform: 'zoom',
            surface: opts.surface,

            async getContext() {
                const [meeting, user, running] = await Promise.all([
                    zoomSdk.getMeetingContext().catch(() => ({})),
                    zoomSdk.getUserContext().catch(() => ({})),
                    zoomSdk.getRunningContext().catch(() => ({}))
                ]);
                const role = (user.role || '').toLowerCase();
                return {
                    platform: 'zoom',
                    meetingId: meeting.meetingUUID || meeting.meetingID || null,
                    isHost: role === 'host' || role === 'cohost' || role === 'co-host',
                    runningContext: running.context || null,     // e.g. inMeeting, inCollaborate
                    startingState: null                          // Zoom: ask newauth's server by meetingId
                };
            },

            /**
             * Zoom has no main stage: Collaborate mode opens the app for everyone who joins.
             * The poll to show is published to newauth's server by the panel (by meetingId),
             * so participants' copies of the app know what to load.
             */
            async shareToStage() {
                await zoomSdk.startCollaborate({ shareScreen: false });
            },

            async stopStage() {
                await zoomSdk.endCollaborate().catch(() => {});
            },

            openExternal(url) {
                // Zoom's embedded browser can't open tabs; this opens the system browser.
                zoomSdk.openUrl({ url });
            },

            onStageChange(fn) {
                zoomSdk.onCollaborateChange(() => fn());
            },

            /** Participants who receive the collaborate prompt call this to join. */
            async joinStage() {
                await zoomSdk.joinCollaborate();
            },

            /**
             * Zoom's in-client OAuth. Resolves { code, codeVerifier }; the server exchanges them
             * for the user's email. Times out after 2 minutes if the user walks away.
             */
            zoomSignIn() {
                return new Promise(async (resolve, reject) => {
                    try {
                        const { verifier, challenge } = await pkcePair();
                        const state = base64url(crypto.getRandomValues(new Uint8Array(12)));
                        const timer = setTimeout(() => reject(new Error('Sign-in timed out')), 120000);
                        zoomSdk.onAuthorized(evt => {
                            if (!evt || evt.state !== state) return;          // not our request
                            clearTimeout(timer);
                            if (!evt.code) return reject(new Error('Sign-in was cancelled'));
                            resolve({ code: evt.code, codeVerifier: verifier });
                        });
                        await zoomSdk.authorize({ codeChallenge: challenge, state });
                    } catch (e) {
                        reject(e);
                    }
                });
            }
        };
    }

    // ── Local testing (localhost only) ─────────────────────────────────────
    // Open http://localhost:<port>/embed/poll/meet/panel?localtest=1 in a normal tab. There is no
    // meeting, so this stands in for the Meet/Zoom SDK: sign-in and the poll UI work as usual,
    // and "Share to stage" opens the stage page in a new tab. Never active on a real domain.
    function localTestMode() {
        const h = global.location.hostname;
        if (h !== 'localhost' && h !== '127.0.0.1') return false;
        try {
            if (new URLSearchParams(global.location.search).get('localtest') === '1') {
                sessionStorage.setItem('na_localtest', '1');
            }
            return sessionStorage.getItem('na_localtest') === '1';
        } catch (e) { return false; }
    }

    function localTestBridge(opts) {
        console.info('[embed] local test mode: no meeting SDK');
        return {
            platform: opts.platform,
            surface: opts.surface,
            async getContext() {
                return { platform: opts.platform, meetingId: 'local-test-meeting', isHost: true,
                         runningContext: 'inMeeting', startingState: null };
            },
            async shareToStage({ stageUrl } = {}) { if (stageUrl) global.open(stageUrl, '_blank'); },
            async stopStage() {},
            async joinStage() {},
            openExternal(url) { global.open(url, '_blank', 'noopener'); },
            onStageChange() {},
            async zoomSignIn() { throw new Error('Zoom sign-in needs the Zoom client (not available in local test)'); }
        };
    }

    // Outside a real meeting the SDKs can wait forever; give up after 10 s.
    function withTimeout(p, ms, what) {
        return Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error(what + ' timed out')), ms))]);
    }

    const MeetingBridge = {
        /** platform and surface usually come from the page URL (/embed/poll/meet/panel, ?embed=meet). */
        async init(opts) {
            if (!opts || !opts.platform) throw new Error('MeetingBridge.init: platform is required');
            if (localTestMode()) return localTestBridge(opts);
            return withTimeout(MeetingBridge._init(opts), 10000, 'Meeting SDK');
        },

        async _init(opts) {
            if (opts.platform === 'meet') {
                if (!opts.meetCloudProjectNumber) throw new Error('MeetingBridge.init: meetCloudProjectNumber is required for Meet');
                return initMeet(opts);
            }
            if (opts.platform === 'zoom') return initZoom(opts);
            throw new Error('MeetingBridge.init: unknown platform ' + opts.platform);
        },

        /** 'meet' | 'zoom' | null, from ?embed= or the /embed/<app>/<platform>/ path. */
        platformFromUrl(loc) {
            loc = loc || global.location;
            const q = new URLSearchParams(loc.search).get('embed');
            if (q === 'meet' || q === 'zoom') return q;
            const m = loc.pathname.match(/^\/embed\/[a-z0-9]+\/(meet|zoom)\//);
            return m ? m[1] : null;
        }
    };

    global.MeetingBridge = MeetingBridge;
})(window);

/* ====================================================================
 * 2. Sign-in panel (/embed/<app>/<platform>/panel)
 * ==================================================================== */

/*
 * Part 2, sign-in panel: the first page of Poll inside Zoom / Google Meet (/embed/<app>/<platform>/panel).
 *
 *  1. Zoom participants whose meeting is already showing a poll: offer to open it.
 *  2. Everyone else: sign in with Google (Meet) or Zoom. The server checks it and returns
 *     this email's poll spaces (as a recovery email would), or creates the first one.
 *     We save them like a recovery link does and open the normal poll UI in embed mode.
 */
(function () {
    'use strict';

    if (!window.NA_EMBED_CFG) return;          // only on the sign-in panel page
    const cfg = window.NA_EMBED_CFG;
    const app = cfg.app || 'poll';
    const api = path => '/embed/' + encodeURIComponent(app) + '/api/' + path;
    const $ = id => document.getElementById(id);
    const status = (msg, isError) => {
        const el = $('status');
        el.textContent = msg || '';
        el.classList.toggle('err', !!isError);
    };
    const show = id => { $(id).hidden = false; };

    /**
     * The app's own page with no ID: the orchestrator resumes the first saved space, which
     * rememberSpaces() just put first, with its raw ID. So the host is the owner, and the raw
     * ID never appears in a URL (the orchestrator replaces the address with the short ID).
     */
    function spaceUrl() {
        // Carry Meet's meet_sdk parameter straight across, as well as remembering it (keepMeetSdkParam).
        const sdk = new URLSearchParams(window.location.search).get('meet_sdk');
        return '/.apps/' + encodeURIComponent(app) + '?embed=' + encodeURIComponent(cfg.platform) + '&surface=panel'
            + (sdk ? '&meet_sdk=' + encodeURIComponent(sdk) : '');
    }

    function stageUrl(pollPath) {
        return '/.apps/' + encodeURIComponent(app) + '/' + pollPath.split('/').map(encodeURIComponent).join('/')
            + '?embed=' + encodeURIComponent(cfg.platform) + '&surface=stage';
    }

    /**
     * Saves the email's spaces the way opening a recovery-email link does: a saved-space entry
     * holding the raw ID with isOwnerAccess, which is what isDataOwner() and owner saves use.
     * spaces: [{ id: raw, hash, name }]
     */
    function rememberSpaces(email, spaces) {
        try {
            const roots = new Set();
            spaces.forEach(sp => { roots.add(sp.id); roots.add(sp.hash); });
            const list = JSON.parse(localStorage.getItem('savedContexts_' + app) || '[]')
                .filter(c => !(c && c.path && roots.has(c.path[0])));
            spaces.slice().reverse().forEach(sp => {
                list.unshift({ path: [sp.id], timestamp: Date.now(), isOwnerAccess: true, labels: [sp.name || email] });
            });
            localStorage.setItem('savedContexts_' + app, JSON.stringify(list.slice(0, 10)));
            sessionStorage.setItem('na_embed', JSON.stringify({
                app, platform: cfg.platform, surface: 'panel', meetProjectNumber: cfg.meetProjectNumber }));
        } catch (e) {
            // Storage blocked in this browser: the poll UI will still open, but as a visitor.
            console.warn('[embed] could not store the poll spaces', e);
        }
    }

    async function postJson(url, body) {
        const res = await fetch(url, {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body)
        });
        const data = await res.json().catch(() => ({}));
        return { ok: res.ok, status: res.status, data };
    }

    async function signIn(payload) {
        status('Signing you in…');
        // newSpaceId: the raw ID for a first-time host's space, made here (like the site's "Create poll")
        // and kept in this browser. The server uses it only if this email has no space yet.
        const r = await postJson(api('signin'), Object.assign({ newSpaceId: crypto.randomUUID() }, payload));
        if (!r.ok) throw new Error(r.data.error || 'Sign-in failed. Please try again.');
        const email = r.data.email;
        const spaces = Array.isArray(r.data.spaces) ? r.data.spaces : [];
        if (spaces.length === 0) throw new Error('Could not set up your poll space. Please try again.');

        rememberSpaces(email, spaces);
        status('Opening…');
        window.location.href = spaceUrl();
    }

    // ── Google (Meet): "Sign in with Google", One Tap shown as Google recommends ──
    function startGoogleSignIn() {
        const s = document.createElement('script');
        s.src = 'https://accounts.google.com/gsi/client';
        s.async = true;
        s.onload = () => {
            google.accounts.id.initialize({
                client_id: cfg.googleClientId,
                callback: r => signIn({ platform: 'meet', credential: r.credential })
                    .catch(e => status(e.message, true)),
                use_fedcm_for_prompt: false          // FedCM isn't available inside Meet add-ons
            });
            const el = $('google-btn');
            el.hidden = false;
            google.accounts.id.renderButton(el, { theme: 'outline', size: 'large', text: 'continue_with', shape: 'pill' });
            google.accounts.id.prompt();
        };
        s.onerror = () => status('Could not load Google sign-in. Check your connection and reopen the add-on.', true);
        document.head.appendChild(s);
    }

    // ── Zoom: in-client OAuth ──
    function startZoomSignIn(bridge) {
        const btn = $('zoom-btn');
        btn.hidden = false;
        btn.onclick = async () => {
            btn.disabled = true;
            try {
                const { code, codeVerifier } = await bridge.zoomSignIn();
                await signIn({ platform: 'zoom', code, codeVerifier });
            } catch (e) {
                status(e.message || 'Sign-in failed. Please try again.', true);
                btn.disabled = false;
            }
        };
    }

    async function main() {
        if (cfg.installedOnly) { show('view-installed'); return; }

        let bridge;
        try {
            bridge = await MeetingBridge.init({
                platform: cfg.platform, surface: 'panel', meetCloudProjectNumber: cfg.meetProjectNumber });
        } catch (e) {
            console.warn('[embed] meeting SDK unavailable', e);
            status('Open Poll from inside a ' + (cfg.platform === 'zoom' ? 'Zoom' : 'Google Meet') + ' meeting.', true);
            return;
        }

        // Zoom: everyone opens the same home URL. If this meeting already shows a poll
        // and this person isn't the host, take them to it.
        if (cfg.platform === 'zoom') {
            const ctx = await bridge.getContext();
            if (ctx.meetingId && (ctx.isHost === false || ctx.runningContext === 'inCollaborate')) {
                const r = await fetch(api('meeting/stage') + '?meetingId=' + encodeURIComponent(ctx.meetingId),
                    { credentials: 'same-origin' }).then(x => x.json()).catch(() => ({}));
                if (r.pollPath) {
                    if (ctx.runningContext === 'inCollaborate') { window.location.href = stageUrl(r.pollPath); return; }
                    show('view-join');
                    $('join-btn').onclick = async () => {
                        try { await bridge.joinStage(); } catch (e) { /* not in collaborate yet: just open */ }
                        window.location.href = stageUrl(r.pollPath);
                    };
                }
            }
        }

        show('view-signin');
        if (cfg.platform === 'meet') startGoogleSignIn();
        else startZoomSignIn(bridge);
    }

    main().catch(e => status(e.message || 'Something went wrong. Please reopen Poll.', true));
})();

/* ====================================================================
 * 3. Embed mode (poll page inside a meeting)
 * ==================================================================== */

/*
 * Part 3, embed mode: runs on the poll page (dotsApp.jsp) inside Zoom / Meet.
 *
 * Gives the orchestrator one thing it calls: NAEmbed.shareToStage(pollPath, pollName)
 * (from the "Share to stage" button the context bar shows in the panel). It:
 *   1. reserves the poll with billing (once per poll; trial, plan, pass or credit),
 *   2. if payment is needed, offers the four options and opens Stripe in the browser,
 *      then carries on by itself once the payment shows up,
 *   3. puts the poll on the meeting's stage (Meet: startActivity; Zoom: collaborate).
 */
(function () {
    'use strict';

    const E = window.NA_EMBED;
    if (!E) return;

    document.documentElement.classList.add('na-embed', 'na-embed-' + E.surface);
    try { sessionStorage.setItem('na_embed', JSON.stringify(E)); } catch (e) { /* storage blocked */ }

    let bridgePromise = null;
    function bridge() {
        // Meet needs a fresh add-on session on every page load inside the add-on.
        if (!bridgePromise) {
            bridgePromise = MeetingBridge.init({
                platform: E.platform, surface: E.surface, meetCloudProjectNumber: E.meetProjectNumber });
        }
        return bridgePromise;
    }
    bridge().catch(e => console.warn('[embed] meeting SDK unavailable', e));

    // group: 'once' = pay as you go, 'plan' = subscription. tag: a short label on the card.
    const OFFERS = [
        { id: 'POLL-SINGLE',   group: 'once', name: 'This poll',    price: '$1.99',  per: '',      note: 'One poll, unlimited votes' },
        { id: 'POLL-PASS-24H', group: 'once', name: 'Meeting pass', price: '$2.99',  per: '',      note: 'Unlimited polls for 24 hours', tag: 'Best for today' },
        { id: 'POLL-MONTHLY',  group: 'plan', name: 'Monthly',      price: '$9.99',  per: '/mo',   note: 'Up to 50 polls a month' },
        { id: 'POLL-YEARLY',   group: 'plan', name: 'Yearly',       price: '$79.99', per: '/yr',   note: 'Up to 1,000 polls a year', tag: 'Save 33%' }
    ];

    // ── Small overlay for billing messages (text only: nothing from the network goes in as HTML) ──

    let overlay = null;
    function closeOverlay() { if (overlay) { overlay.remove(); overlay = null; } }

    function openOverlay(title, text) {
        closeOverlay();
        overlay = document.createElement('div');
        overlay.className = 'na-embed-overlay';
        overlay.setAttribute('role', 'dialog');
        overlay.setAttribute('aria-modal', 'true');
        const card = document.createElement('div');
        card.className = 'na-embed-card';
        const h = document.createElement('h2'); h.textContent = title;
        const p = document.createElement('p');  p.textContent = text;
        card.append(h, p);
        overlay.appendChild(card);
        overlay.addEventListener('click', ev => { if (ev.target === overlay) closeOverlay(); });
        document.body.appendChild(overlay);
        return card;
    }

    function addButton(card, label, onClick, quiet) {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'na-embed-btn' + (quiet ? ' quiet' : '');
        b.textContent = label;
        b.onclick = onClick;
        card.appendChild(b);
        return b;
    }

    async function api(method, url, body) {
        const res = await fetch(url, {
            method, credentials: 'same-origin',
            headers: body ? { 'Content-Type': 'application/json' } : {},
            body: body ? JSON.stringify(body) : undefined
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || data.message || ('Request failed (' + res.status + ')'));
        return data;
    }

    // ── Billing ─────────────────────────────────────────────────────────────

    function offerCard(o, onPick) {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'na-offer' + (o.tag ? ' has-tag' : '');
        if (o.tag) {
            const t = document.createElement('span'); t.className = 'na-offer-tag'; t.textContent = o.tag;
            b.appendChild(t);
        }
        const n = document.createElement('span'); n.className = 'na-offer-name'; n.textContent = o.name;
        const pr = document.createElement('span'); pr.className = 'na-offer-price'; pr.textContent = o.price;
        if (o.per) { const per = document.createElement('small'); per.textContent = o.per; pr.appendChild(per); }
        const note = document.createElement('span'); note.className = 'na-offer-note'; note.textContent = o.note;
        b.append(n, pr, note);
        b.setAttribute('aria-label', o.name + ', ' + o.price + (o.per ? ' per ' + (o.per === '/mo' ? 'month' : 'year') : '') + '. ' + o.note);
        b.onclick = () => onPick(o, b);
        return b;
    }

    function offerPayment(pollPath, pollName) {
        const card = openOverlay('Your free trial polls are used',
            'Pick how to pay. Payment opens in your browser; this updates by itself when it’s done.');
        card.classList.add('na-embed-card-wide');

        let busy = false;
        async function pick(o, btn) {
            if (busy) return;
            busy = true;
            card.querySelectorAll('.na-offer').forEach(x => { x.disabled = true; });
            btn.classList.add('is-loading');
            try {
                const { url } = await api('POST', '/vn/billing/checkout', { offer: o.id });
                (await bridge()).openExternal(url);
                waitForPayment(pollPath, pollName);
            } catch (e) {
                openOverlay('Payment isn’t available right now', e.message);
            }
        }

        [['once', 'Pay as you go'], ['plan', 'Plans']].forEach(([group, label]) => {
            const h = document.createElement('div'); h.className = 'na-offer-group'; h.textContent = label;
            const grid = document.createElement('div'); grid.className = 'na-offer-grid';
            OFFERS.filter(o => o.group === group).forEach(o => grid.appendChild(offerCard(o, pick)));
            card.append(h, grid);
        });
        addButton(card, 'Have a code?', () => redeemCode(() => shareToStage(pollPath, pollName)), true)
            .classList.add('na-embed-btn-center');
        addButton(card, 'Not now', closeOverlay, true).classList.add('na-embed-btn-center');
    }

    /**
     * "Redeem a code": free polls from a coupon go to the signed-in host's account (or their team's).
     * after: what to do once it worked (e.g. retry Share to stage); without it, just say so.
     */
    function redeemCode(after) {
        const card = openOverlay('Redeem a code', 'Enter your code to add free credits to your account.');
        const input = document.createElement('input');
        input.className = 'na-embed-input';
        input.placeholder = 'e.g. LAUNCH10';
        input.autocomplete = 'off';
        input.spellcheck = false;
        input.maxLength = 40;
        input.setAttribute('aria-label', 'Code');
        const msg = document.createElement('p');
        msg.className = 'na-embed-msg';
        msg.setAttribute('role', 'status');
        card.append(input, msg);

        let busy = false;
        const go = async () => {
            const code = input.value.trim();
            if (!code || busy) return;
            busy = true; btn.disabled = true; msg.textContent = 'Checking…';
            try {
                const r = await api('POST', '/vn/billing/coupon/redeem', { code });
                const until = r.expiresAt ? ' Use them by ' + new Date(r.expiresAt).toLocaleDateString() + '.' : '';
                const done = openOverlay((r.label || (r.quantity + ' credits')) + ' added', 'They’re used before anything you pay for.' + until);
                addButton(done, after ? 'Continue' : 'OK', () => { closeOverlay(); if (after) after(); });
            } catch (e) {
                msg.textContent = e.message;
                busy = false; btn.disabled = false; input.focus();
            }
        };
        input.addEventListener('keydown', e => { if (e.key === 'Enter') go(); });
        const btn = addButton(card, 'Redeem', go);
        addButton(card, 'Cancel', closeOverlay, true);
        setTimeout(() => input.focus(), 50);
    }

    function waitForPayment(pollPath, pollName) {
        const card = openOverlay('Finish paying in your browser', 'Come back here when you’re done. This continues by itself.');
        addButton(card, 'Cancel', () => { clearInterval(timer); closeOverlay(); }, true);
        const timer = setInterval(async () => {
            if (!overlay) return clearInterval(timer);
            try {
                const s = await api('GET', '/vn/billing/poll/status');
                const paid = s.credits > 0 || s.passCredits > 0 || s.passActiveUntil
                    || (s.periodQuota && s.periodQuota !== 0 && s.status === 'active');
                if (paid) { clearInterval(timer); closeOverlay(); shareToStage(pollPath, pollName); }
            } catch (e) { /* keep waiting */ }
        }, 3000);
    }

    // ── Share to stage ──────────────────────────────────────────────────────

    function stageUrl(pollPath) {
        return location.origin + '/.apps/' + encodeURIComponent(E.app || 'poll') + '/' + pollPath.split('/').map(encodeURIComponent).join('/')
            + '?embed=' + encodeURIComponent(E.platform) + '&surface=stage';
    }

    async function shareToStage(pollPath, pollName) {
        let r;
        try {
            r = await api('POST', '/vn/billing/poll/reserve', { pollPath });
        } catch (e) {
            openOverlay('Couldn’t start the poll', e.message);
            return;
        }
        if (!r.allowed) {
            if (r.reason === 'signin_needed') {
                const card = openOverlay('Please sign in again', 'Your sign-in has expired. Sign in to use your plan.');
                addButton(card, 'Sign in', () => { location.href = '/embed/' + encodeURIComponent(E.app || 'poll') + '/' + E.platform + '/panel'; });
                return;
            }
            offerPayment(pollPath, pollName);
            return;
        }

        try {
            const b = await bridge();
            if (E.platform === 'zoom') {
                const ctx = await b.getContext();
                if (ctx.meetingId) await api('PUT', '/embed/' + encodeURIComponent(E.app || 'poll') + '/api/meeting/stage', { meetingId: ctx.meetingId, pollPath });
                await b.shareToStage();
            } else {
                await b.shareToStage({ stageUrl: stageUrl(pollPath), data: { pollPath, pollName: pollName || '' } });
            }
            showShareLink(pollPath, true);
        } catch (e) {
            console.warn('[embed] share to stage failed', e);
            openOverlay('Couldn’t share to the stage', 'Make sure you’re in a meeting, then try again.');
        }
    }

    /** After sharing: the poll's plain link, for anyone who can't open the app (phones, blocked add-ons). */
    /** The poll's link with Copy link. onStage: just shared to stage (changes the heading). */
    function showShareLink(pollPath, onStage) {
        const link = location.origin + '/.apps/' + encodeURIComponent(E.app || 'poll') + '/' + pollPath.split('/').map(encodeURIComponent).join('/');
        const card = openOverlay(onStage ? 'Your poll is on the stage' : 'Poll link',
            onStage ? 'Anyone who can’t open the app can vote with this link. Paste it into the meeting chat.'
                    : 'Paste it into the meeting chat: anyone can vote with it, no app needed.');
        const field = document.createElement('input');
        field.type = 'text';
        field.readOnly = true;
        field.value = link;
        field.className = 'na-embed-link';
        field.setAttribute('aria-label', 'Poll link');
        field.onfocus = () => field.select();
        card.appendChild(field);
        const copyBtn = addButton(card, 'Copy link', async () => {
            try {
                await navigator.clipboard.writeText(link);
            } catch (e) {
                field.select();                     // clipboard blocked in this frame: select it for Ctrl/Cmd+C
                document.execCommand && document.execCommand('copy');
            }
            copyBtn.textContent = 'Copied';
        });
        addButton(card, 'Done', closeOverlay, true);
    }

    /** "Billing": Stripe's manage-billing page (change or cancel a plan, cards, invoices) in the browser. */
    async function openBilling() {
        try {
            const { url } = await api('POST', '/vn/billing/portal', { product: 'poll' });
            (await bridge()).openExternal(url);
        } catch (e) {
            // 404 = never bought anything; 401 = not signed in
            openOverlay('Billing', /No billing/i.test(e.message)
                ? 'You don’t have a plan yet. You’ll see payment options when your free polls are used.'
                : e.message);
        }
    }

    /**
     * A yes/no question in our own pop-up. Meet and Zoom run us in a sandboxed frame where the browser's
     * confirm() is blocked and returns false at once, so the orchestrator asks through this instead.
     * Resolves true (OK) or false (Cancel).
     */
    function confirmBox(message, opts) {
        const o = opts || {};
        return new Promise(resolve => {
            const card = openOverlay(o.title || 'Are you sure?', message);
            const ok = addButton(card, o.ok || 'OK', () => { closeOverlay(); resolve(true); });
            if (o.danger) ok.classList.add('na-embed-btn-danger');
            addButton(card, o.cancel || 'Cancel', () => { closeOverlay(); resolve(false); }, true);
        });
    }

    /** "Delete my poll space": confirm, delete on the server, forget it here, back to sign-in. */
    function deleteSpace(rawTenantId, spaceName) {
        const card = openOverlay('Delete ' + (spaceName || 'your poll space') + '?',
            'All your polls, answers and votes will be deleted for good. Anyone with a poll link will see nothing. ' +
            'Your billing history is kept. This can’t be undone.');
        addButton(card, 'Delete everything', async () => {
            try {
                await api('POST', '/newauth/api/deletespace/' + encodeURIComponent(E.app || 'poll'), { rawTenantId });
                try {
                    const key = 'savedContexts_' + (E.app || 'poll');
                    const list = JSON.parse(localStorage.getItem(key) || '[]')
                        .filter(c => !(Array.isArray(c.path) && c.path[0] === rawTenantId));
                    localStorage.setItem(key, JSON.stringify(list));
                } catch (e) { /* storage blocked: nothing saved to forget */ }
                location.href = '/embed/' + encodeURIComponent(E.app || 'poll') + '/' + E.platform + '/panel';
            } catch (e) {
                openOverlay('Couldn’t delete your poll space', e.message);
            }
        }).classList.add('na-embed-btn-danger');
        addButton(card, 'Cancel', closeOverlay, true);
    }

    window.NAEmbed = {
        platform: E.platform,
        surface: E.surface,
        shareToStage,
        openBilling,
        showLink: pollPath => showShareLink(pollPath, false),
        deleteSpace,
        confirm: confirmBox,
        redeemCode: () => redeemCode(null)
    };
})();
