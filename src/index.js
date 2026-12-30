const BASE_URL = "https://www.stream4free.tv";
const DOUBO_BASE_URL = "https://doubo.tv";
const TVRADIOZAP_BASE_URL = "https://tvradiozap.eu";

const IPTVORG_INDEX_URL = "https://iptv-org.github.io/api/streams.json";
const IPTVORG_CACHE_TTL_MS = 6 * 60 * 60 * 1000; // 6h
const IPTVORG_MAX_CHECKS = 5;

let iptvOrgMemCache = { ts: 0, streams: [] };
const iptvOrgPickedCache = new Map(); // channelId -> { url, ts }

const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
  "Access-Control-Allow-Headers": "*",
};

function redirect302(target) {
  return new Response(null, {
    status: 302,
    headers: {
      Location: target,
      ...CORS_HEADERS,
      "Cache-Control": "no-store",
    },
  });
}

function safeDecode(value) {
  let current = value;
  for (let i = 0; i < 3; i++) {
    try {
      const next = decodeURIComponent(current);
      if (next === current) break;
      current = next;
    } catch {
      break;
    }
  }
  return current;
}

function cleanMasterUrl(rawUrl) {
  const decoded = safeDecode(rawUrl);
  const u = new URL(decoded);

  for (const [key, val] of [...u.searchParams.entries()]) {
    const decodedVal = safeDecode(val);
    if (
      /%7B|%7D|\{|\}/i.test(val) ||
      decodedVal.includes("{") ||
      decodedVal.includes("}")
    ) {
      u.searchParams.delete(key);
    }
  }

  return u.toString();
}

function unwrapIfProxied(targetUrl) {
  try {
    const parsed = new URL(targetUrl);
    if (
      parsed.hostname.includes("doubo-proxy") &&
      parsed.searchParams.get("url")
    ) {
      return safeDecode(parsed.searchParams.get("url"));
    }
  } catch {}
  return targetUrl;
}

// --- Fonctions du backup (stream4free / tvradiozap) ---
function extractM3u8(html) {
  const sourceMatch = html.match(/<source\b[^>]*\bsrc=["']([^"']+\.m3u8[^"']*)["']/i);
  if (sourceMatch)
    return sourceMatch[1].replace(/&amp;/g, "&").trim();

  const rawMatch = html.match(/https?:\/\/[^\s"'<>]+\.m3u8[^\s"'<>]*/i);
  if (rawMatch)
    return rawMatch[0].replace(/\\\//g, "/").trim();

  return null;
}

function extractIframeUrls(html, baseUrl) {
  const urls = [];
  const regex = /<iframe\b[^>]*\bsrc=["']([^"']+)["']/gi;
  let match;

  while ((match = regex.exec(html)) !== null) {
    const raw = match[1].replace(/&amp;/g, "&").trim();
    if (!raw || raw.startsWith("about:") || raw.includes("cdn-cgi")) continue;
    try {
      urls.push(new URL(raw, baseUrl).toString());
    } catch {}
  }

  return [...new Set(urls)];
}

function toProxyUrl(origin, targetUrl, headersObj) {
  const encoded = btoa(
    unescape(encodeURIComponent(JSON.stringify({ u: targetUrl, h: headersObj })))
  )
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");

  return `${origin}/proxy?d=${encoded}`;
}

function fromProxyToken(token) {
  const b64 = token.replace(/-/g, "+").replace(/_/g, "/");
  const pad = b64.length % 4 ? "=".repeat(4 - (b64.length % 4)) : "";
  return JSON.parse(decodeURIComponent(escape(atob(b64 + pad))));
}

async function handlePlaylistOrSegment(origin, targetUrl, headersObj) {
  const res = await fetch(targetUrl, {
    headers: headersObj,
    redirect: "follow",
  });

  if (!res.ok) {
    return new Response(`Upstream ${res.status}`, {
      status: 502,
      headers: CORS_HEADERS,
    });
  }

  const contentType = res.headers.get("Content-Type") || "";
  const isPlaylist =
    /\.m3u8(?:$|[?#])/i.test(targetUrl) || /mpegurl/i.test(contentType);

  if (!isPlaylist) {
    return new Response(res.body, {
      status: 200,
      headers: {
        "Content-Type": contentType || "application/octet-stream",
        ...CORS_HEADERS,
        "Cache-Control": "no-store",
      },
    });
  }

  const text = await res.text();
  const base = new URL(res.url || targetUrl);

  function rewriteUrl(rawUrl) {
    try {
      const absoluteUrl = new URL(rawUrl.trim(), base).toString();
      return toProxyUrl(origin, absoluteUrl, headersObj);
    } catch {
      return rawUrl;
    }
  }

  const rewritten = text
    .replace(/^\uFEFF/, "")
    .split(/\r?\n/)
    .map((line) => {
      const trimmed = line.trim();
      if (!trimmed) return line;
      if (trimmed.startsWith("#")) {
        return line.replace(
          /URI="([^"]+)"/g,
          (_, uri) => `URI="${rewriteUrl(uri)}"`
        );
      }
      return rewriteUrl(trimmed);
    })
    .join("\n");

  return new Response(rewritten, {
    status: 200,
    headers: {
      "Content-Type": "application/vnd.apple.mpegurl",
      ...CORS_HEADERS,
      "Cache-Control": "no-store",
    },
  });
}

// --- Fonctions /master (ABR) avec support &ref= ---
function rewriteManifest(manifestText, manifestUrl, workerOrigin, useProxy = false, customRef = "") {
  const base = new URL(manifestUrl);
  const route = useProxy ? "/proxy" : "/doubo";
  const refParam = customRef ? `&ref=${encodeURIComponent(customRef)}` : "";

  return manifestText
    .split(/\r?\n/)
    .map((line) => {
      const trimmed = line.trim();
      if (!trimmed) return line;

      if (trimmed.startsWith("#")) {
        return line.replace(/URI="([^"]+)"/g, (_, uri) => {
          try {
            const resolved = unwrapIfProxied(new URL(uri, base).toString());
            return `URI="${workerOrigin}${route}?url=${encodeURIComponent(resolved)}${refParam}"`;
          } catch {
            return `URI="${uri}"`;
          }
        });
      }

      try {
        const resolved = unwrapIfProxied(new URL(trimmed, base).toString());
        return `${workerOrigin}${route}?url=${encodeURIComponent(resolved)}${refParam}`;
      } catch {
        return line;
      }
    })
    .join("\n");
}

async function fetchManifestWithHeaders(targetUrl, customRef = "") {
  const headerSets = [];

  if (customRef) {
    let origin = "";
    try {
      origin = new URL(customRef).origin;
    } catch {}
    headerSets.push({
      "User-Agent": UA,
      Accept: "application/vnd.apple.mpegurl, application/x-mpegURL, */*",
      Referer: customRef,
      ...(origin ? { Origin: origin } : {}),
    });
  }

  headerSets.push(
    {
      "User-Agent": UA,
      Accept: "application/vnd.apple.mpegurl, application/x-mpegURL, */*",
      Referer: "https://www.doubo.live/",
      Origin: "https://www.doubo.live",
    },
    {
      "User-Agent": UA,
      Accept: "*/*",
    }
  );

  for (const headers of headerSets) {
    try {
      const res = await fetch(targetUrl, { headers, redirect: "follow" });
      if (!res.ok) continue;

      const text = await res.text();
      if (text.includes("#EXTM3U")) {
        return { ok: true, text, finalUrl: res.url || targetUrl };
      }
    } catch {}
  }

  return { ok: false, text: "", finalUrl: targetUrl };
}

async function handleMaster(request, rawTarget, useProxy = false, customRef = "") {
  const decoded = safeDecode(rawTarget);
  const candidates = [decoded];

  try {
    const cleaned = cleanMasterUrl(decoded);
    if (!candidates.includes(cleaned)) candidates.push(cleaned);
  } catch {}

  const origin = new URL(request.url).origin;

  for (const candidate of candidates) {
    const fetched = await fetchManifestWithHeaders(candidate, customRef);
    if (!fetched.ok) continue;

    const rewritten = rewriteManifest(
      fetched.text,
      fetched.finalUrl,
      origin,
      useProxy,
      customRef
    );

    return new Response(rewritten, {
      status: 200,
      headers: {
        "Content-Type": "application/vnd.apple.mpegurl; charset=utf-8",
        ...CORS_HEADERS,
        "Cache-Control": "no-store",
      },
    });
  }

  return new Response(
    "Manifest indisponible ou protégé par contexte de session",
    {
      status: 502,
      headers: {
        ...CORS_HEADERS,
        "Cache-Control": "no-store",
      },
    }
  );
}

async function handleProxy(rawTarget, customRef = "") {
  const target = unwrapIfProxied(safeDecode(rawTarget));
  const reqHeaders = {
    "User-Agent": UA,
    Accept: "*/*",
    Referer: customRef || "https://www.doubo.live/",
  };

  if (customRef) {
    try {
      reqHeaders.Origin = new URL(customRef).origin;
    } catch {}
  }

  try {
    const res = await fetch(target, {
      headers: reqHeaders,
      redirect: "follow",
    });

    const headers = new Headers(res.headers);
    Object.entries(CORS_HEADERS).forEach(([k, v]) => headers.set(k, v));
    headers.set("Cache-Control", "no-store");

    return new Response(res.body, {
      status: res.status,
      headers,
    });
  } catch {
    return new Response("Upstream proxy error", {
      status: 502,
      headers: CORS_HEADERS,
    });
  }
}

// --- Fonctions IPTV-org (auto-renouvellement) ---
async function isIptvOrgStreamAlive(streamUrl) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 4500);
  try {
    const res = await fetch(streamUrl, {
      method: "GET",
      headers: {
        "User-Agent": UA,
        Accept: "application/vnd.apple.mpegurl, application/x-mpegURL, */*",
      },
      redirect: "follow",
      signal: controller.signal,
    });
    if (!res.ok) return false;
    const text = await res.text();
    return text.includes("#EXTM3U") || text.includes("#EXTINF") || res.status === 200;
  } catch {
    return false;
  } finally {
    clearTimeout(timeout);
  }
}

async function getIptvOrgStreams() {
  const now = Date.now();
  if (
    iptvOrgMemCache.streams.length &&
    now - iptvOrgMemCache.ts < IPTVORG_CACHE_TTL_MS
  ) {
    return iptvOrgMemCache.streams;
  }

  const res = await fetch(IPTVORG_INDEX_URL, {
    headers: { "User-Agent": UA },
    cf: { cacheTtl: 3600, cacheEverything: true },
  });
  if (!res.ok) return iptvOrgMemCache.streams;

  const data = await res.json();
  const filtered = Array.isArray(data)
    ? data.filter((item) => item && item.channel && item.url)
    : [];

  iptvOrgMemCache = { ts: now, streams: filtered };
  return filtered;
}

async function resolveIptvOrgChannel(channelId, env) {
  const kvKey = `iptvorg:url:${channelId}`;
  const now = Date.now();

  let candidateUrl = null;
  const memEntry = iptvOrgPickedCache.get(channelId);
  if (memEntry && now - memEntry.ts < 24 * 60 * 60 * 1000) {
    candidateUrl = memEntry.url;
  } else if (env?.IPTV_KV) {
    candidateUrl = await env.IPTV_KV.get(kvKey);
  }

  if (candidateUrl && (await isIptvOrgStreamAlive(candidateUrl))) {
    return candidateUrl;
  }

  const allStreams = await getIptvOrgStreams();
  const target = channelId.toLowerCase();
  const baseId = target.split("@")[0];

  let matches = allStreams.filter((s) => {
    const ch = String(s.channel || "").toLowerCase();
    return ch === target || ch === baseId || ch.startsWith(baseId + "@");
  });

  if (!matches.length && !baseId.includes(".")) {
    matches = allStreams.filter((s) =>
      String(s.channel || "").toLowerCase().startsWith(baseId + ".")
    );
  }

  for (const item of matches.slice(0, IPTVORG_MAX_CHECKS)) {
    if (await isIptvOrgStreamAlive(item.url)) {
      iptvOrgPickedCache.set(channelId, { url: item.url, ts: now });
      if (env?.IPTV_KV) {
        await env.IPTV_KV.put(kvKey, item.url, { expirationTtl: 86400 });
      }
      return item.url;
    }
  }

  return null;
}

export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    const url = new URL(request.url);
    const pathname = url.pathname;
    const rawTarget = url.searchParams.get("url");
    const customRef = url.searchParams.get("ref") || "";

    // 1. Health check
    if (pathname === "/" || pathname === "/health") {
      return new Response(
        JSON.stringify({
          status: "ok",
          routes: [
            "/master",
            "/stream/:slug.m3u8",
            "/doubo",
            "/tvradiozap",
            "/tvradiozap/:slug.m3u8",
            "/iptvorg/:channelId.m3u8",
            "/proxy",
          ],
          sources: {
            base: BASE_URL,
            doubo: DOUBO_BASE_URL,
            tvradiozap: TVRADIOZAP_BASE_URL,
            iptvorg: IPTVORG_INDEX_URL,
          },
        }),
        {
          status: 200,
          headers: {
            "Content-Type": "application/json; charset=utf-8",
            ...CORS_HEADERS,
          },
        }
      );
    }

    // 2. Route stream4free restaurée
    const streamMatch = pathname.match(/^\/stream\/([a-z0-9-]+)\.m3u8$/i);
    if (streamMatch) {
      const slug = streamMatch[1];
      const pageRes = await fetch(`${BASE_URL}/${slug}`, {
        headers: {
          "User-Agent": UA,
          Referer: `${BASE_URL}/`,
          "Accept-Language": "fr-FR,fr;q=0.9,en-US;q=0.8",
        },
      });

      if (!pageRes.ok) {
        return new Response(`Page error ${pageRes.status}`, {
          status: 502,
          headers: CORS_HEADERS,
        });
      }

      const html = await pageRes.text();
      const m3u8Url = extractM3u8(html);

      if (!m3u8Url) {
        return new Response("Stream not found", {
          status: 404,
          headers: CORS_HEADERS,
        });
      }

      const headersObj = {
        "User-Agent": UA,
        Referer: `${BASE_URL}/`,
        Origin: BASE_URL,
      };

      return handlePlaylistOrSegment(url.origin, m3u8Url, headersObj);
    }

    // 3. Route tvradiozap/:slug.m3u8 restaurée
    const zapMatch = pathname.match(/^\/tvradiozap\/([a-z0-9_/-]+)\.m3u8$/i);
    if (zapMatch) {
      const slug = zapMatch[1].replace(/^\/+/, "");
      const candidateUrls = [
        `${TVRADIOZAP_BASE_URL}/${slug}`,
        `${TVRADIOZAP_BASE_URL}/${slug}.html`,
        `${TVRADIOZAP_BASE_URL}/tv/${slug}.php`,
      ];

      let html = "";
      let pageUrl = candidateUrls[0];
      let foundPage = false;

      for (const candidate of candidateUrls) {
        const res = await fetch(candidate, {
          headers: {
            "User-Agent": UA,
            Referer: `${TVRADIOZAP_BASE_URL}/`,
            "Accept-Language": "fr-FR,fr;q=0.9,ar;q=0.8,en-US;q=0.7",
          },
        });
        if (res.ok) {
          html = await res.text();
          pageUrl = candidate;
          foundPage = true;
          break;
        }
      }

      if (!foundPage) {
        return new Response("TVRadioZap page not found", {
          status: 404,
          headers: CORS_HEADERS,
        });
      }

      let m3u8Url = extractM3u8(html);
      let resolvedReferer = pageUrl;

      if (!m3u8Url) {
        const iframes = extractIframeUrls(html, pageUrl);
        for (const iframeUrl of iframes) {
          const iframeRes = await fetch(iframeUrl, {
            headers: {
              "User-Agent": UA,
              Referer: pageUrl,
              "Accept-Language": "fr-FR,fr;q=0.9,ar;q=0.8,en-US;q=0.7",
            },
          });
          if (!iframeRes.ok) continue;
          const iframeHtml = await iframeRes.text();
          m3u8Url = extractM3u8(iframeHtml);
          if (m3u8Url) {
            resolvedReferer = iframeUrl;
            break;
          }
        }
      }

      if (!m3u8Url) {
        return new Response("Stream not found", {
          status: 404,
          headers: CORS_HEADERS,
        });
      }

      const headersObj = {
        "User-Agent": UA,
        Referer: resolvedReferer,
        Origin: new URL(resolvedReferer).origin,
      };

      return handlePlaylistOrSegment(url.origin, m3u8Url, headersObj);
    }

    // 4. Route /master (ABR) avec support &ref=
    if (pathname === "/master") {
      if (!rawTarget) {
        return new Response("Missing url parameter", {
          status: 400,
          headers: CORS_HEADERS,
        });
      }
      const useProxy = url.searchParams.get("proxy") === "1";
      return handleMaster(request, rawTarget, useProxy, customRef);
    }

    // 5. Routes /doubo et /tvradiozap (302 pour /master)
    if (pathname === "/doubo" || pathname === "/tvradiozap") {
      if (!rawTarget) {
        return new Response("Missing url parameter", {
          status: 400,
          headers: CORS_HEADERS,
        });
      }
      return redirect302(unwrapIfProxied(safeDecode(rawTarget)));
    }

    // 6. Route /proxy hybride (?d=... pour stream4free/tvradiozap, ?url=... pour /master)
    if (pathname === "/proxy") {
      const token = url.searchParams.get("d");
      if (token) {
        try {
          const { u, h } = fromProxyToken(token);
          return handlePlaylistOrSegment(url.origin, u, h);
        } catch {
          return new Response("Invalid token", {
            status: 400,
            headers: CORS_HEADERS,
          });
        }
      }

      if (rawTarget) {
        return handleProxy(rawTarget, customRef);
      }

      return new Response("Missing token or url parameter", {
        status: 400,
        headers: CORS_HEADERS,
      });
    }

    // 7. Route IPTV-org avec renouvellement automatique
    const iptvOrgMatch = pathname.match(/^\/iptvorg\/([a-z0-9._-]+)\.m3u8$/i);
    if (iptvOrgMatch) {
      const channelId = decodeURIComponent(iptvOrgMatch[1]);
      const resolvedUrl = await resolveIptvOrgChannel(channelId, env);

      if (!resolvedUrl) {
        return new Response("IPTV-org stream unavailable", {
          status: 502,
          headers: CORS_HEADERS,
        });
      }

      if (url.searchParams.get("proxy") === "1") {
        return handlePlaylistOrSegment(url.origin, resolvedUrl, {
          "User-Agent": UA,
          Accept: "*/*",
        });
      }

      return redirect302(resolvedUrl);
    }

    return new Response("Not found", { status: 404, headers: CORS_HEADERS });
  },
};
