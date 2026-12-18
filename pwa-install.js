/* App install card (PWA). Shown ONLY when the browser itself fires `beforeinstallprompt`,
   i.e. Chrome, Edge and Samsung Internet on Android and computers, and only once the site
   really is installable. Nothing is shown on iPhone/iPad or in Safari/Firefox: those browsers
   have no install event, and people who know the Share > Add to Home Screen route can still
   use it (the manifest and icons make it open full screen with the EagleVision icon).
   "Not now" hides the card for 30 days. Loaded on the homepage, About, the join page and the
   host login and setup screens. It is hidden while a host session is live (body.in-session)
   and never loaded on the student workspace, so it never covers anything during a class. */
(function () {
    var KEY = 'eagleInstallDismissedAt';
    var SNOOZE_MS = 30 * 24 * 60 * 60 * 1000;
    var deferred = null, card = null;

    function installed() {
        return (window.matchMedia && window.matchMedia('(display-mode: standalone)').matches) || navigator.standalone === true;
    }
    function snoozed() {
        var t = 0; try { t = Number(localStorage.getItem(KEY)) || 0; } catch (e) { }
        return Date.now() - t < SNOOZE_MS;
    }
    function hide() { if (card) { card.remove(); card = null; } document.body.classList.remove('has-install-card'); }

    function show() {
        if (card || !deferred) return;
        card = document.createElement('div');
        card.className = 'install-card';
        card.setAttribute('role', 'region');
        card.setAttribute('aria-label', 'Install EagleVision');
        card.innerHTML =
            '<img class="install-card-icon" src="/assets/icons/icon-192.png" alt="" width="40" height="40">' +
            '<div class="install-card-text"><strong>Get the EagleVision app</strong>' +
            '<span>Opens in its own window. No app store needed.</span></div>' +
            '<button type="button" class="install-card-btn">Install</button>' +
            '<button type="button" class="install-card-close" aria-label="Not now"><span class="material-icons" aria-hidden="true">close</span></button>';
        card.querySelector('.install-card-btn').addEventListener('click', function () {
            var e = deferred; deferred = null; hide();
            if (!e) return;
            e.prompt();
            // Whatever they pick, the browser won't offer this event again on this visit.
            e.userChoice.then(function (r) {
                if (r && r.outcome === 'dismissed') { try { localStorage.setItem(KEY, String(Date.now())); } catch (err) { } }
            }).catch(function () { });
        });
        card.querySelector('.install-card-close').addEventListener('click', function () {
            try { localStorage.setItem(KEY, String(Date.now())); } catch (e) { }
            hide();
        });
        document.body.appendChild(card);
        document.body.classList.add('has-install-card');   // lets a page keep its bottom buttons clear of the card
    }

    window.addEventListener('beforeinstallprompt', function (e) {
        // Our card replaces Chrome's own mini bar, so people see one offer, not two.
        e.preventDefault();
        if (installed() || snoozed()) return;
        deferred = e;
        // Give the page a moment so the card doesn't land on top of first paint.
        setTimeout(show, 1500);
    });
    window.addEventListener('appinstalled', function () { deferred = null; hide(); });
})();
