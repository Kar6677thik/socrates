// Runs before the first paint. A file of its own because the page's policy allows no inline scripts.
try { var t = localStorage.getItem('theme'); if (t) document.documentElement.dataset.theme = t; } catch (e) {}

// The app's own script didn't load: the page is from an earlier version, or the connection dropped. Load the page again
// once, and if that doesn't help say so, rather than stay empty.
addEventListener('error', function (e) {
  if (!(e.target instanceof HTMLScriptElement)) return;
  try {
    if (Date.now() - Number(sessionStorage.getItem('reloaded') || 0) > 30000) {
      sessionStorage.setItem('reloaded', String(Date.now()));
      location.reload();
      return;
    }
  } catch (err) {}
  var root = document.getElementById('root');
  if (root) root.textContent = "Socrates couldn't load. Check your connection, then refresh this page.";
}, true);
