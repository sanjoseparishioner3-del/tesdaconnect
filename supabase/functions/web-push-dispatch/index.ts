import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.48.1';
import webPush from 'npm:web-push@3.6.7';
import { timingSafeEqual } from 'node:crypto';

type Delivery = {
  id: string;
  event_key: string;
  endpoint: string;
  p256dh: string;
  auth_key: string;
  title: string;
  body: string;
  url: string;
  attempts: number;
};

const allowedPushHosts = /^(fcm\.googleapis\.com|updates\.push\.services\.mozilla\.com|web\.push\.apple\.com|[a-z0-9-]+\.notify\.windows\.com)$/;

Deno.serve(async (request) => {
  const expected = Deno.env.get('PUSH_DISPATCH_SECRET') ?? '';
  const incoming = request.headers.get('x-tesda-push-secret') ?? '';
  const encoder = new TextEncoder();
  const key = encoder.encode(expected);
  const presented = encoder.encode(incoming);
  if (request.method !== 'POST' || !key.length || presented.length !== key.length || !timingSafeEqual(key, presented)) {
    return Response.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const url = Deno.env.get('SUPABASE_URL');
  const secret = Deno.env.get('APP_SECRET_KEY') ?? Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
  const subject = Deno.env.get('WEB_PUSH_SUBJECT');
  const publicKey = Deno.env.get('WEB_PUSH_PUBLIC_KEY');
  const privateKey = Deno.env.get('WEB_PUSH_PRIVATE_KEY');
  if (!url || !secret || !subject || !publicKey || !privateKey) {
    return Response.json({ error: 'Missing notification configuration' }, { status: 503 });
  }

  const db = createClient(url, secret, { auth: { persistSession: false, autoRefreshToken: false } });
  const claimed = await db.rpc('claim_push_deliveries', { p_limit: 24 });
  if (claimed.error) {
    console.error('Could not claim push deliveries', claimed.error.code);
    return Response.json({ error: 'Could not load push deliveries' }, { status: 503 });
  }

  let sent = 0;
  const deliveries = (claimed.data ?? []) as Delivery[];
  for (let offset = 0; offset < deliveries.length; offset += 6) {
    await Promise.all(deliveries.slice(offset, offset + 6).map(async (delivery) => {
      let outcome: 'sent' | 'expired' | 'discard' | 'retry' = 'discard';
      const endpoint = new URL(delivery.endpoint);
      if (endpoint.protocol === 'https:' && !endpoint.port && !endpoint.username && !endpoint.password &&
        allowedPushHosts.test(endpoint.hostname)) {
        try {
          await webPush.sendNotification(
            { endpoint: endpoint.href, keys: { p256dh: delivery.p256dh, auth: delivery.auth_key } },
            JSON.stringify({ title: delivery.title, body: delivery.body, url: delivery.url, tag: delivery.event_key }),
            { vapidDetails: { subject, publicKey, privateKey }, TTL: 3600, timeout: 7000 },
          );
          sent += 1;
          outcome = 'sent';
        } catch (error) {
          const status = typeof error === 'object' && error !== null && 'statusCode' in error ? Number(error.statusCode) : 0;
          outcome = status === 404 || status === 410 ? 'expired' : 'retry';
          console.warn('Notification provider returned', status || 'no response');
        }
      }
      const result = await db.rpc('finish_push_delivery', { p_id: delivery.id, p_attempt: delivery.attempts, p_outcome: outcome });
      if (result.error) console.error('Could not finish push delivery', result.error.code);
    }));
  }
  return Response.json({ processed: deliveries.length, sent });
});
