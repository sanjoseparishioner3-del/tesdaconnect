import { getSupabaseClient } from '@/lib/supabase';

export async function currentSubscription() {
  if (!('serviceWorker' in navigator)) return null;
  const worker = await navigator.serviceWorker.getRegistration();
  return worker?.pushManager?.getSubscription() ?? null;
}

export async function turnOffDevicePush() {
  const subscription = await currentSubscription();
  if (!subscription) return;
  const client = getSupabaseClient();
  // Local unsubscribe also stops delivery during an offline sign-out.
  const removed = await subscription.unsubscribe();
  const result = client && navigator.onLine
    ? await client.rpc('remove_push_subscription', { p_endpoint: subscription.endpoint })
    : null;
  if (!removed && result?.error !== null) throw new Error('Could not disable notifications on this device.');
}
