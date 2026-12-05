(function () {
  const mobileMenuBtn = document.getElementById('mobileMenuBtn');
  const mobileNav = document.getElementById('mobileNav');
  const menuIconClosed = document.getElementById('menuIconClosed');
  const menuIconOpen = document.getElementById('menuIconOpen');

  if (!mobileMenuBtn || !mobileNav) return;

  function setMenuOpen(open) {
    mobileNav.classList.toggle('hidden', !open);
    if (menuIconClosed) menuIconClosed.classList.toggle('hidden', open);
    if (menuIconOpen) menuIconOpen.classList.toggle('hidden', !open);
    mobileMenuBtn.setAttribute('aria-expanded', open ? 'true' : 'false');
    mobileMenuBtn.setAttribute('aria-label', open ? 'Menü schließen' : 'Menü öffnen');
  }

  mobileMenuBtn.addEventListener('click', () => {
    const isHidden = mobileNav.classList.contains('hidden');
    setMenuOpen(isHidden);
  });

  document.querySelectorAll('.mobile-nav-link').forEach((link) => {
    link.addEventListener('click', () => {
      if (!mobileNav.classList.contains('hidden')) {
        setMenuOpen(false);
      }
    });
  });

  // Schließen per Escape-Taste inkl. Fokus-Rückgabe auf den Menü-Button
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !mobileNav.classList.contains('hidden')) {
      setMenuOpen(false);
      mobileMenuBtn.focus();
    }
  });

  // Schließen bei Klick außerhalb der Kopfzeile
  document.addEventListener('click', (e) => {
    if (mobileNav.classList.contains('hidden')) return;
    const header = mobileMenuBtn.closest('header');
    if (header && !header.contains(e.target)) {
      setMenuOpen(false);
    }
  });
})();
