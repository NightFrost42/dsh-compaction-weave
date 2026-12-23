// Pure leaf UI locale resolver shared across runtime diagnostics, commands, RPC, and client.
// Zero internal imports so every bundle graph remains acyclic.

/**
 * Normalize a raw locale tag (`'zh-CN'`, `'en-US'`, `'zh'`, `'en'`) to `'zh' | 'en' | null`.
 * @param {unknown} raw
 * @returns {'zh' | 'en' | null}
 */
function normalizeLocaleTag(raw) {
  if (typeof raw !== 'string') return null;
  const tag = raw.trim().toLowerCase();
  if (!tag) return null;
  if (tag === 'zh' || tag.startsWith('zh-') || tag.startsWith('zh_')) return 'zh';
  if (tag === 'en' || tag.startsWith('en-') || tag.startsWith('en_')) return 'en';
  return null;
}

/**
 * Resolve the effective UI language (`'zh' | 'en'`):
 * explicit `locale` -> `language` ('zh' | 'en') -> `'auto'` uses `hostLocale` -> fallback `'zh'`.
 *
 * @param {{ locale?: unknown, language?: unknown, hostLocale?: unknown }} [options]
 * @returns {'zh' | 'en'}
 */
export function resolveUiLocale({ locale, language, hostLocale } = {}) {
  const explicit = normalizeLocaleTag(locale);
  if (explicit) return explicit;
  const configured = normalizeLocaleTag(language);
  if (configured) return configured;
  const host = normalizeLocaleTag(hostLocale);
  if (host) return host;
  return 'zh';
}

/**
 * Resolve message language for commands and failure notices (`'zh' | 'en' | 'bilingual'`):
 * returns `'zh'` or `'en'` when explicitly determined; returns `'bilingual'` when
 * `locale`, `language` (`'auto'`/unset), and `hostLocale` are all undetermined.
 *
 * @param {{ locale?: unknown, language?: unknown, hostLocale?: unknown }} [options]
 * @returns {'zh' | 'en' | 'bilingual'}
 */
export function resolveMessageLocale({ locale, language, hostLocale } = {}) {
  const explicit = normalizeLocaleTag(locale);
  if (explicit) return explicit;
  const configured = normalizeLocaleTag(language);
  if (configured) return configured;
  const host = normalizeLocaleTag(hostLocale);
  if (host) return host;
  return 'bilingual';
}
