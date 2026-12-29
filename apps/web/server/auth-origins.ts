export function localPreviewOrigins(baseURL: string, environment: string | undefined): string[] {
  if (environment !== "development") return [];

  const url = new URL(baseURL);
  if (url.hostname === "127.0.0.1") url.hostname = "localhost";
  else if (url.hostname === "localhost") url.hostname = "127.0.0.1";
  else return [];

  return [url.origin];
}

export function allowedOrigins(
  baseURL: string,
  environment: string | undefined,
  extra?: string,
): string[] {
  const origins = new Set<string>(localPreviewOrigins(baseURL, environment));
  if (extra) {
    for (const part of extra.split(",")) {
      const trimmed = part.trim();
      if (!trimmed) continue;
      try {
        origins.add(new URL(trimmed).origin);
      } catch {
        // Ignore malformed entries rather than crashing startup.
      }
    }
  }
  return [...origins];
}
