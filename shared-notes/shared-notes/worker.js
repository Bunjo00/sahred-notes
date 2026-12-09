/**
 * Cloudflare Worker for the site.
 *
 * - Web requests: serve the app's files (index.html, js/, css/…).
 * - POST /api/turn: short-lived relay ("TURN") keys for calls, members only.
 * - Once a day (see "triggers" in wrangler.jsonc): ping Supabase so the free
 *   database never goes to sleep. Unlike GitHub's scheduled actions, Cloudflare
 *   cron jobs don't switch themselves off when the repo has no new commits.
 *
 * Calls relay setup (optional, free up to 1,000 GB/month):
 *   Cloudflare dashboard → Realtime → TURN Server → Create, then add two secrets
 *   to this Worker (Settings → Variables and Secrets): TURN_KEY_ID and TURN_KEY_API_TOKEN.
 *   Without them, calls still work on most networks (direct connection only).
 */
export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === '/api/turn') return turn(request, env, url);
    return env.ASSETS.fetch(request);
  },

  async scheduled(_event, env, ctx) {
    ctx.waitUntil(keepAlive(env));
  },
};

const json = (body, status = 200) => new Response(JSON.stringify(body), {
  status,
  headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' },
});

async function turn(request, env, url) {
  if (request.method !== 'POST') return json({ error: 'method' }, 405);
  // Same-site only: browsers send Origin on POST; reject other sites.
  const origin = request.headers.get('Origin');
  if (origin && origin !== url.origin) return json({ error: 'origin' }, 403);

  const token = (request.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '');
  if (!token || token.length > 4096) return json({ error: 'auth' }, 401);

  // Only people who entered the group password get relay keys.
  const check = await fetch(`${env.SUPABASE_URL}/rest/v1/rpc/is_member`, {
    method: 'POST',
    headers: { apikey: env.SUPABASE_KEY, Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: '{}',
  });
  if (!check.ok || (await check.json()) !== true) return json({ error: 'not a member' }, 403);

  if (!env.TURN_KEY_ID || !env.TURN_KEY_API_TOKEN) return json({ iceServers: null, relay: false });

  const res = await fetch(`https://rtc.live.cloudflare.com/v1/turn/keys/${env.TURN_KEY_ID}/credentials/generate-ice-servers`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${env.TURN_KEY_API_TOKEN}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ ttl: 6 * 60 * 60 }),   // keys stop working after 6 hours
  });
  if (!res.ok) return json({ iceServers: null, relay: false, error: `turn ${res.status}` });
  const data = await res.json();
  return json({ iceServers: data.iceServers, relay: true });
}

async function keepAlive(env) {
  const res = await fetch(`${env.SUPABASE_URL}/rest/v1/rpc/keep_alive`, {
    method: 'POST',
    headers: { apikey: env.SUPABASE_KEY, 'Content-Type': 'application/json' },
    body: '{}',
  });
  if (!res.ok) throw new Error(`Supabase keep-alive failed: ${res.status} ${await res.text()}`);
}
