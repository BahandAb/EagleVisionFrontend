// Registered on every page so returning visitors always get the network-first service worker
// (see sw.js). Failure is harmless: the site works the same, just without offline fallback.
if ('serviceWorker' in navigator) {
    window.addEventListener('load', function () {
        navigator.serviceWorker.register('/sw.js').catch(function () {});
    });
}
// Stop Chrome's own "Add to Home screen" bar from popping up on its own (e.g. in the middle of
// a class). The install card in pwa-install.js offers it instead, on the homepage, About, the
// join page and the host login/setup screens. The browser menu's Install option still works everywhere.
window.addEventListener('beforeinstallprompt', function (e) { e.preventDefault(); });
