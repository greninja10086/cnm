const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, PATCH, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, X-API-Key",
};

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...corsHeaders,
    },
  });
}

function extractUrl(body = "") {
  const m = body.match(/链接：(https?:\/\/\S+)/) || body.match(/(https?:\/\/\S+)/);
  return m ? m[1] : "";
}

// 安全读取 EdgeOne 控制台配置的全局环境变量
function getEnv(key, fallback = "") {
  try {
    return typeof globalThis[key] !== "undefined" && globalThis[key] !== ""
      ? globalThis[key]
      : fallback;
  } catch {
    return fallback;
  }
}

// 腾讯云 EdgeOne 标准入口监听
addEventListener("fetch", (event) => {
  event.respondWith(handleRequest(event.request));
});

async function handleRequest(request) {
  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: corsHeaders });
  }

  const GITHUB_OWNER = getEnv("GITHUB_OWNER");
  const GITHUB_TOKEN = getEnv("GITHUB_TOKEN");
  const repo = getEnv("GITHUB_REPO", "lead");
  const API_SECRET = getEnv("API_SECRET");

  if (!GITHUB_OWNER || !GITHUB_TOKEN) {
    return jsonResponse({ error: "Server env not configured" }, 500);
  }

  const ghHeaders = {
    "Authorization": `Bearer ${GITHUB_TOKEN}`,
    "Accept": "application/vnd.github+json",
    "User-Agent": "edgeone-bookmark-relay",
    "X-GitHub-Api-Version": "2022-11-28",
  };

  if (request.method === "GET") {
    const ghRes = await fetch(
      `https://api.github.com/repos/${GITHUB_OWNER}/${repo}/issues?state=open&per_page=100&direction=asc`,
      { headers: ghHeaders }
    );
    const ghText = await ghRes.text();
    if (!ghRes.ok) {
      return jsonResponse({ error: "GitHub API error", status: ghRes.status, detail: ghText }, ghRes.status);
    }
    const issues = JSON.parse(ghText).filter((item) => !item.pull_request);
    const bookmarks = issues
      .map((issue) => ({
        number: issue.number,
        title: issue.title,
        url: extractUrl(issue.body || ""),
        module: issue.labels?.[0]?.name || "未分类",
      }))
      .filter((b) => b.url);
    const modules = [...new Set(bookmarks.map((b) => b.module))];
    return jsonResponse({ ok: true, modules, bookmarks });
  }

  if (request.method !== "POST" && request.method !== "DELETE" && request.method !== "PATCH") {
    return jsonResponse({ error: "Method Not Allowed" }, 405);
  }

  const authHeader = request.headers.get("Authorization") || "";
  const apiKey = request.headers.get("X-API-Key") || "";
  const bearer = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";

  if (!API_SECRET || (bearer !== API_SECRET && apiKey !== API_SECRET)) {
    return jsonResponse({ error: "Unauthorized" }, 401);
  }

  if (request.method === "DELETE") {
    const urlObj = new URL(request.url);
    let number = Number(urlObj.searchParams.get("number"));
    if (!number) {
      try {
        const body = await request.json();
        number = Number(body.number);
      } catch {}
    }
    if (!Number.isInteger(number) || number <= 0) {
      return jsonResponse({ ok: false, error: "Invalid issue number" }, 400);
    }

    const ghRes = await fetch(
      `https://api.github.com/repos/${GITHUB_OWNER}/${repo}/issues/${number}`,
      {
        method: "PATCH",
        headers: {
          ...ghHeaders,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ state: "closed" }),
      }
    );

    const ghText = await ghRes.text();
    if (!ghRes.ok) {
      return jsonResponse({ ok: false, error: "GitHub API error", status: ghRes.status, detail: ghText }, ghRes.status);
    }
    return jsonResponse({ ok: true, number });
  }

  if (request.method === "PATCH") {
    let payload;
    try {
      payload = await request.json();
    } catch {
      return jsonResponse({ ok: false, error: "Invalid JSON" }, 400);
    }

    const number = Number(payload.number);
    if (!Number.isInteger(number) || number <= 0) {
      return jsonResponse({ ok: false, error: "Invalid issue number" }, 400);
    }

    const title = (payload.title || "").toString().trim();
    const url = (payload.url || "").toString().trim();

    const updateData = {};
    if (title) updateData.title = title;
    if (url) {
      if (!/^https?:\/\/\S+$/i.test(url)) {
        return jsonResponse({ ok: false, error: "Invalid url" }, 400);
      }
      updateData.body = `链接：${url}`;
    }

    if (Object.keys(updateData).length === 0) {
      return jsonResponse({ ok: false, error: "title or url is required" }, 400);
    }

    const ghRes = await fetch(
      `https://api.github.com/repos/${GITHUB_OWNER}/${repo}/issues/${number}`,
      {
        method: "PATCH",
        headers: {
          ...ghHeaders,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(updateData),
      }
    );

    const ghText = await ghRes.text();
    if (!ghRes.ok) {
      return jsonResponse({ ok: false, error: "GitHub API error", status: ghRes.status, detail: ghText }, ghRes.status);
    }

    return jsonResponse({ ok: true, number, title: updateData.title, url: url || undefined });
  }

  let payload;
  try {
    payload = await request.json();
  } catch {
    return jsonResponse({ error: "Invalid JSON" }, 400);
  }

  const title = (payload.title || payload.url || "").toString().trim();
  if (!title) {
    return jsonResponse({ error: "title or url is required" }, 400);
  }
  const lines = [];
  if (payload.url) lines.push(`链接：${payload.url}`);
  if (payload.note) lines.push(`\n${payload.note}`);
  const body = lines.join("\n") || title;

  const mod = (payload.module || "").toString().trim().slice(0, 50);
  const labels = mod
    ? [mod]
    : Array.isArray(payload.labels)
    ? payload.labels
    : undefined;

  const ghRes = await fetch(`https://api.github.com/repos/${GITHUB_OWNER}/${repo}/issues`, {
    method: "POST",
    headers: {
      ...ghHeaders,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ title, body, labels }),
  });

  const ghText = await ghRes.text();
  if (!ghRes.ok) {
    return jsonResponse({ error: "GitHub API error", status: ghRes.status, detail: ghText }, ghRes.status);
  }

  const issue = JSON.parse(ghText);
  return jsonResponse({
    ok: true,
    number: issue.number,
    html_url: issue.html_url,
    module: mod || "未分类",
  }, 201);
}
