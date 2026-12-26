(() => {
  'use strict';

  // Idempotent guard prevents double-initialization if theme sections re-render.
  if (window.__q12027AppEmbedInitialized) return;
  window.__q12027AppEmbedInitialized = true;

  const currentScript = document.currentScript;
  const shop = currentScript ? currentScript.getAttribute('data-shop') : null;
  const apiEndpoint = currentScript ? currentScript.getAttribute('data-api-endpoint') : null;

  function boot() {
    // Replace with your migrated ScriptTag UI logic.
    // Note: Respect Shopify Customer Privacy API before setting non-essential cookies.
    if (window.Shopify && window.Shopify.designMode) {
      // Safe no-op preview behavior inside the Shopify Theme Editor.
      return;
    }
    if (!shop) return;
    document.dispatchEvent(
      new CustomEvent('q1-2027-app-embed:ready', {
        detail: { shop, apiEndpoint: apiEndpoint || null },
      }),
    );
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot, { once: true });
  } else {
    boot();
  }
})();
