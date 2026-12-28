// Applies the saved colour theme before the page paints. Kept in its own file
// so it can run in <head> under the site's content security policy.
(function () {
  var saved = null;
  try { saved = localStorage.getItem('lv_theme'); } catch (e) { /* storage blocked */ }
  document.documentElement.setAttribute('data-theme', saved === 'light' ? 'light' : 'dark');
})();
