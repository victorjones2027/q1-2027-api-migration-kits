import type {
  DetectedScriptTag,
  FetchLike,
  MigrationTarget,
  ScriptCategory,
  ScriptTagScanReport,
} from './types.ts';

const ASYNC_LOAD_FN_RE = /function\s+asyncLoad\s*\(\s*\)\s*\{([\s\S]*?)\}/gi;
const URL_ARRAY_RE = /var\s+urls\s*=\s*\[([\s\S]*?)\]/gi;
const QUOTED_STRING_RE = /(["'])((?:\\.|(?!\1)[^\\])*)\1/g;
const SCRIPT_TAG_SRC_RE = /<script\b[^>]*\bsrc\s*=\s*["']([^"']*(?:shopify_script_tag|script_tag|shop=[^"']*\.myshopify\.com)[^"']*)["']/gi;
const WEB_PIXELS_RE = /webPixelsManager|web-pixels-manager|Shopify\.analytics\.publish/i;
const MAX_HTML_BYTES = 5 * 1024 * 1024;
const BLOCKED_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '0.0.0.0', '169.254.169.254']);

interface ClassificationRule {
  pattern: RegExp;
  category: ScriptCategory;
  recommendedTarget: MigrationTarget;
  rationale: string;
}

const CLASSIFICATION_RULES: ClassificationRule[] = [
  {
    pattern: /google-analytics|googletagmanager|gtag\/js|analytics\.js|segment\.com|mixpanel|amplitude|hotjar|clarity\.ms|plausible|posthog|heap|fullstory/i,
    category: 'analytics_pixel',
    recommendedTarget: 'web_pixel',
    rationale: 'Analytics/telemetry tracking script; migrate to sandboxed Web Pixels API for checkout coverage and consent compliance.',
  },
  {
    pattern: /connect\.facebook\.net|fbevents|tiktok|snapchat|pinterest|ads\.twitter|doubleclick|klaviyo.*onsite|bing\.com\/bat|criteo|taboola|outbrain/i,
    category: 'marketing_pixel',
    recommendedTarget: 'web_pixel',
    rationale: 'Marketing/ad-conversion pixel; migrate to Web Pixels API so Customer Privacy API consent signals are respected.',
  },
  {
    pattern: /intercom|zendesk|gorgias|tidio|crisp\.chat|drift|freshchat|livechat|tawk\.to|reamaze/i,
    category: 'chat_support',
    recommendedTarget: 'theme_app_embed',
    rationale: 'Storefront chat/support widget needs DOM rendering; migrate to Theme App Extension (App Embed Block).',
  },
  {
    pattern: /judge\.me|yotpo|loox|stamped|okendo|trustpilot|reviews\.io|junip|feefo|bazaarvoice/i,
    category: 'reviews_social',
    recommendedTarget: 'theme_app_embed',
    rationale: 'Reviews/social-proof UI widget renders on storefront pages; migrate to Theme App Extension (App Block or App Embed).',
  },
  {
    pattern: /onetrust|cookiebot|cookieyes|pandectes|consentmo|gdpr|termly|usercentrics|complianz/i,
    category: 'consent_privacy',
    recommendedTarget: 'theme_app_embed',
    rationale: 'Cookie/consent banner renders UI and sets privacy state; migrate to Theme App Extension (App Embed) integrated with Shopify Customer Privacy API.',
  },
  {
    pattern: /privy|justuno|wheelio|smile\.io|loyaltylion|rebuy|afterpay|klarna|affirm|sezzle|popup|banner|announcement|upsell|swatch|wishlist|currency|translate|accessibility|audioeye|accessibe/i,
    category: 'ui_widget',
    recommendedTarget: 'theme_app_embed',
    rationale: 'Visual storefront widget or DOM enhancer; migrate to Theme App Extension (App Embed Block).',
  },
];

function decodeJsEscapedUrl(raw: string): string {
  return raw
    .replace(/\\\//g, '/')
    .replace(/\\u([0-9a-fA-F]{4})/g, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)))
    .replace(/\\x([0-9a-fA-F]{2})/g, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)))
    .trim();
}

function normalizeCandidateUrl(raw: string): { url: string; host: string } | null {
  const decoded = decodeJsEscapedUrl(raw);
  if (!decoded) return null;
  const absolute = decoded.startsWith('//') ? `https:${decoded}` : decoded;
  try {
    const parsed = new URL(absolute);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    return { url: parsed.toString(), host: parsed.hostname.toLowerCase() };
  } catch {
    return null;
  }
}

export function classifyScriptUrl(url: string): {
  category: ScriptCategory;
  recommendedTarget: MigrationTarget;
  rationale: string;
} {
  for (const rule of CLASSIFICATION_RULES) {
    if (rule.pattern.test(url)) {
      return {
        category: rule.category,
        recommendedTarget: rule.recommendedTarget,
        rationale: rule.rationale,
      };
    }
  }
  return {
    category: 'unknown',
    recommendedTarget: 'manual_audit',
    rationale: 'Inspect whether this script modifies the DOM (Theme App Embed) or only collects events (Web Pixel).',
  };
}

/**
 * Statically scans Shopify storefront HTML for legacy Online Store Script Tags
 * injected via `asyncLoad()` or script-tag loader patterns.
 *
 * Reminder: Shopify froze new/updated ScriptTags on 2026-10-01 and stops
 * injecting existing ScriptTags into storefronts on 2027-03-01.
 */
export function detectStorefrontScriptTags(
  html: string,
  target = 'inline-html',
  now: Date = new Date(),
): ScriptTagScanReport {
  const seen = new Map<string, DetectedScriptTag>();
  let hasAsyncLoad = false;
  let asyncLoadUrlCount = 0;

  ASYNC_LOAD_FN_RE.lastIndex = 0;
  for (const match of html.matchAll(ASYNC_LOAD_FN_RE)) {
    hasAsyncLoad = true;
    const body = match[1] ?? '';

    URL_ARRAY_RE.lastIndex = 0;
    const arrayMatches = [...body.matchAll(URL_ARRAY_RE)];
    for (const arrMatch of arrayMatches) {
      const arrayBody = arrMatch[1] ?? '';
      QUOTED_STRING_RE.lastIndex = 0;
      for (const strMatch of arrayBody.matchAll(QUOTED_STRING_RE)) {
        const candidate = normalizeCandidateUrl(strMatch[2] ?? '');
        if (!candidate) continue;
        asyncLoadUrlCount++;
        if (!seen.has(candidate.url)) {
          const info = classifyScriptUrl(candidate.url);
          seen.set(candidate.url, {
            url: candidate.url,
            host: candidate.host,
            source: 'asyncLoad',
            ...info,
          });
        }
      }
    }

    // Fallback when asyncLoad assigns urls[i] or s.src directly without `var urls = [...]`.
    if (arrayMatches.length === 0) {
      const directSrcRe = /\.src\s*=\s*(["'])((?:\\.|(?!\1)[^\\])*)\1/gi;
      for (const srcMatch of body.matchAll(directSrcRe)) {
        const candidate = normalizeCandidateUrl(srcMatch[2] ?? '');
        if (!candidate) continue;
        asyncLoadUrlCount++;
        if (!seen.has(candidate.url)) {
          const info = classifyScriptUrl(candidate.url);
          seen.set(candidate.url, {
            url: candidate.url,
            host: candidate.host,
            source: 'asyncLoad',
            ...info,
          });
        }
      }
    }
  }

  // Also check explicit script-tag query/path markers outside asyncLoad.
  SCRIPT_TAG_SRC_RE.lastIndex = 0;
  for (const match of html.matchAll(SCRIPT_TAG_SRC_RE)) {
    const candidate = normalizeCandidateUrl(match[1] ?? '');
    if (!candidate || seen.has(candidate.url)) continue;
    const info = classifyScriptUrl(candidate.url);
    seen.set(candidate.url, {
      url: candidate.url,
      host: candidate.host,
      source: 'cdn_script_tag',
      ...info,
    });
  }

  // Check Shopify inline comment marker / loader hints if no function body matched.
  if (!hasAsyncLoad && /window\.attachEvent\(['"]onload['"],\s*asyncLoad\)|addEventListener\(['"]load['"],\s*asyncLoad/i.test(html)) {
    hasAsyncLoad = true;
  }

  const detectedScripts = [...seen.values()];
  const hasWebPixelsManager = WEB_PIXELS_RE.test(html);

  let riskLevel: ScriptTagScanReport['riskLevel'] = 'none';
  if (detectedScripts.length > 0) {
    riskLevel = 'high';
  } else if (hasAsyncLoad) {
    riskLevel = 'low';
  }

  const webPixelCount = detectedScripts.filter((s) => s.recommendedTarget === 'web_pixel').length;
  const appEmbedCount = detectedScripts.filter((s) => s.recommendedTarget === 'theme_app_embed').length;
  const manualCount = detectedScripts.filter((s) => s.recommendedTarget === 'manual_audit').length;

  let summary: string;
  if (detectedScripts.length > 0) {
    summary = `Detected ${detectedScripts.length} legacy ScriptTag URL(s) (${appEmbedCount} Theme App Embed, ${webPixelCount} Web Pixel, ${manualCount} manual audit). Storefront injection stops 2027-03-01.`;
  } else if (hasAsyncLoad) {
    summary = 'Found empty or dynamically populated asyncLoad() loader with no static ScriptTag URLs extracted.';
  } else {
    summary = 'No legacy asyncLoad() ScriptTag injections detected in the provided HTML.';
  }

  return {
    target,
    scannedAt: now.toISOString(),
    hasAsyncLoad,
    asyncLoadUrlCount,
    hasWebPixelsManager,
    riskLevel,
    shutdownDate: '2027-03-01',
    freezeDate: '2026-10-01',
    detectedScripts,
    summary,
  };
}

export async function fetchAndScanStorefront(
  rawUrl: string,
  options?: { fetchImpl?: FetchLike; timeoutMs?: number },
): Promise<ScriptTagScanReport> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`Invalid URL: "${rawUrl}".`);
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error(`Unsupported URL scheme "${parsed.protocol}". Only http/https are allowed.`);
  }
  const hostname = parsed.hostname.toLowerCase();
  if (BLOCKED_HOSTS.has(hostname) || hostname.endsWith('.local')) {
    throw new Error(`Refusing to fetch private/local host "${hostname}".`);
  }

  const fetchImpl = options?.fetchImpl ?? globalThis.fetch;
  const timeoutMs = options?.timeoutMs ?? 10_000;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const response = await fetchImpl(parsed.toString(), {
      method: 'GET',
      redirect: 'follow',
      headers: {
        'User-Agent': 'shopify-q1-compliance-scanner/1.0 (+https://github.com/victorjones2027/q1-2027-api-migration-kits)',
        Accept: 'text/html,application/xhtml+xml',
      },
      signal: controller.signal,
    });
    if (!response.ok) {
      throw new Error(`HTTP ${response.status} while fetching ${parsed.origin}${parsed.pathname}`);
    }
    const contentLengthHeader = response.headers.get('content-length');
    if (contentLengthHeader) {
      const len = Number(contentLengthHeader);
      if (Number.isFinite(len) && len > MAX_HTML_BYTES) {
        throw new Error(`Response exceeds maximum allowed HTML size (${MAX_HTML_BYTES} bytes).`);
      }
    }
    const html = await response.text();
    if (Buffer.byteLength(html, 'utf8') > MAX_HTML_BYTES) {
      throw new Error(`Response body exceeds maximum allowed HTML size (${MAX_HTML_BYTES} bytes).`);
    }
    return detectStorefrontScriptTags(html, parsed.toString());
  } finally {
    clearTimeout(timer);
  }
}

export function formatScanReport(report: ScriptTagScanReport): string {
  const lines: string[] = [
    `Shopify ScriptTag Static Scan — ${report.target}`,
    `Scanned: ${report.scannedAt}`,
    `Risk Level: ${report.riskLevel.toUpperCase()} (freeze: ${report.freezeDate}, shutdown: ${report.shutdownDate})`,
    `asyncLoad() present: ${report.hasAsyncLoad ? 'yes' : 'no'} | Web Pixels Manager: ${report.hasWebPixelsManager ? 'yes' : 'no'}`,
    `Summary: ${report.summary}`,
  ];

  if (report.detectedScripts.length > 0) {
    lines.push('');
    lines.push('Detected Scripts:');
    for (const s of report.detectedScripts) {
      lines.push(`  - [${s.recommendedTarget}] (${s.category}) ${s.url}`);
      lines.push(`    Source: ${s.source} | Host: ${s.host}`);
      lines.push(`    Note: ${s.rationale}`);
    }
    lines.push('');
    lines.push(
      'IMPORTANT: Migrating to a Theme App Extension (App Embed) requires the merchant to manually enable the toggle inside Online Store -> Themes -> Customize -> App embeds. Shopify provides no API to auto-enable an App Embed.',
    );
  }

  return lines.join('\n');
}
