// Load test: many simulated users hitting the live system at the same time.
// Usage: node e2e-functional/load-test.mjs
// Needs IT_SUPABASE_URL and IT_SUPABASE_ANON_KEY for the database stage (public, read-only call).

const SITE = process.env.FT_BASE_URL ?? 'https://tesdaconnect-tesda2.vercel.app';
const SB_URL = process.env.IT_SUPABASE_URL ?? '';
const SB_KEY = process.env.IT_SUPABASE_ANON_KEY ?? '';

const stages = [
  { name: 'Website (sign-in page)', users: 10, seconds: 20, req: () => fetch(`${SITE}/login`) },
  { name: 'Website (sign-in page)', users: 25, seconds: 20, req: () => fetch(`${SITE}/login`) },
  { name: 'Website (sign-in page)', users: 50, seconds: 20, req: () => fetch(`${SITE}/login`) },
];
if (SB_URL && SB_KEY) {
  const rpc = () =>
    fetch(`${SB_URL}/rest/v1/rpc/get_public_institutions`, {
      method: 'POST',
      headers: { apikey: SB_KEY, Authorization: `Bearer ${SB_KEY}`, 'Content-Type': 'application/json' },
      body: '{}',
    });
  stages.push({ name: 'Database (institution list)', users: 10, seconds: 15, req: rpc });
  stages.push({ name: 'Database (institution list)', users: 25, seconds: 15, req: rpc });
}

const pct = (sorted, p) => sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))];

async function runStage(stage) {
  const times = [];
  let errors = 0;
  const end = Date.now() + stage.seconds * 1000;
  const user = async () => {
    while (Date.now() < end) {
      const t0 = performance.now();
      try {
        const res = await stage.req();
        await res.arrayBuffer();
        if (!res.ok) errors += 1;
      } catch {
        errors += 1;
      }
      times.push(performance.now() - t0);
    }
  };
  const started = Date.now();
  await Promise.all(Array.from({ length: stage.users }, user));
  const elapsed = (Date.now() - started) / 1000;
  const s = [...times].sort((a, b) => a - b);
  const avg = s.reduce((a, b) => a + b, 0) / s.length;
  return {
    target: stage.name,
    users: stage.users,
    seconds: stage.seconds,
    requests: s.length,
    perSecond: (s.length / elapsed).toFixed(1),
    avgMs: Math.round(avg),
    p50Ms: Math.round(pct(s, 50)),
    p95Ms: Math.round(pct(s, 95)),
    maxMs: Math.round(s[s.length - 1]),
    errors,
    errorRate: `${((errors / s.length) * 100).toFixed(2)}%`,
  };
}

console.log(`TESDA Connect load test — ${new Date().toISOString()}`);
console.log(`Site: ${SITE}`);
const results = [];
for (const stage of stages) {
  console.log(`\n> ${stage.name}: ${stage.users} simultaneous users for ${stage.seconds}s ...`);
  const r = await runStage(stage);
  results.push(r);
  console.log(
    `  requests ${r.requests} | ${r.perSecond} req/s | avg ${r.avgMs} ms | median ${r.p50Ms} ms | 95% under ${r.p95Ms} ms | slowest ${r.maxMs} ms | errors ${r.errors} (${r.errorRate})`,
  );
}
console.log('\nSUMMARY');
console.table(results);
