/**
 * Origin + path only, for URLs shown to the agent from network activity:
 * query strings and fragments often carry tokens or personal data.
 */
export function redactUrl(raw: string): string {
  try {
    const url = new URL(raw);
    if (url.protocol === "data:" || url.protocol === "blob:") {
      return `${url.protocol}…`;
    }
    // Opaque pages (about:blank, chrome-error:) have the origin "null".
    if (url.origin === "null") {
      return `${url.protocol}${url.host ? `//${url.host}` : ""}${url.pathname}`;
    }
    const suffix = url.search || url.hash ? "?…" : "";
    return `${url.origin}${url.pathname}${suffix}`;
  } catch {
    return (raw.split(/[?#]/)[0] ?? "").slice(0, 200);
  }
}
