/**
 * Minimal Shopify Web Pixel scaffold for migrating analytics/conversion ScriptTags.
 *
 * Copy into your Shopify app's `extensions/q1-2027-web-pixel/src/index.ts` alongside
 * `@shopify/web-pixels-extension` (kept outside this repo to preserve zero dependencies).
 *
 * After deploying, activate the pixel per store using the `webPixelCreate` GraphQL
 * mutation (`write_pixels` + `read_customer_events` scopes required).
 */

interface MinimalRegisterArgs {
  analytics: {
    subscribe(eventName: string, handler: (event: Record<string, unknown>) => void): void;
  };
  settings: {
    endpoint_url?: string;
  };
  browser: {
    cookie: {
      get(name: string): Promise<string | null>;
    };
  };
  init: {
    context: {
      document?: { location?: { href?: string } };
    };
  };
}

export function registerPixel({ analytics, settings, init }: MinimalRegisterArgs): void {
  const endpoint = settings.endpoint_url;
  if (!endpoint || !endpoint.startsWith('https://')) {
    return;
  }

  const send = (eventName: string, event: Record<string, unknown>): void => {
    const payload = JSON.stringify({
      event: eventName,
      timestamp: new Date().toISOString(),
      pageUrl: init.context.document?.location?.href ?? null,
      data: event.data ?? null,
    });
    // `keepalive: true` helps prevent dropped events during page unload / checkout navigation.
    void fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: payload,
      keepalive: true,
    }).catch(() => {
      // Never throw unhandled errors inside the sandboxed pixel runtime.
    });
  };

  analytics.subscribe('page_viewed', (event) => send('page_viewed', event));
  analytics.subscribe('product_viewed', (event) => send('product_viewed', event));
  analytics.subscribe('checkout_completed', (event) => send('checkout_completed', event));
}
