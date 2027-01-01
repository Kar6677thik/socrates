// Before the first paint. A file of its own because the page's policy allows no inline scripts.
try { var t = localStorage.getItem('theme'); if (t) document.documentElement.dataset.theme = t; } catch (e) {}
