/**
 * Cloudflare Worker for the site.
 *
 * - Web requests: just serve the app's files (index.html, js/, css/…).
 * - Once a day (see "triggers" in wrangler.jsonc): ping Supabase so the free
 *   database never goes to sleep. Unlike GitHub's scheduled actions, Cloudflare
 *   cron jobs don't switch themselves off when the repo has no new commits.
 */
export default {
  async fetch(request, env) {
    return env.ASSETS.fetch(request);
  },

  async scheduled(_event, env, ctx) {
    ctx.waitUntil(keepAlive(env));
  },
};

async function keepAlive(env) {
  const res = await fetch(`${env.SUPABASE_URL}/rest/v1/rpc/keep_alive`, {
    method: 'POST',
    headers: { apikey: env.SUPABASE_KEY, 'Content-Type': 'application/json' },
    body: '{}',
  });
  if (!res.ok) throw new Error(`Supabase keep-alive failed: ${res.status} ${await res.text()}`);
}
