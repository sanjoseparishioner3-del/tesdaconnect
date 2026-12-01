import React from 'react';
import { Bell, BellOff } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { currentSubscription, turnOffDevicePush } from '@/lib/pwaPushNotifications';
import { getSupabaseClient } from '@/lib/supabase';

const publicKey = typeof import.meta.env.VITE_WEB_PUSH_PUBLIC_KEY === 'string'
  ? import.meta.env.VITE_WEB_PUSH_PUBLIC_KEY
  : '';

function supportsPush() {
  return Boolean(publicKey && window.isSecureContext &&
    'Notification' in window && 'serviceWorker' in navigator && 'PushManager' in window);
}

export function PushNotificationsButton({ isOnline, userId }: { isOnline: boolean; userId: string }) {
  const [enabled, setEnabled] = React.useState(false);
  const [busy, setBusy] = React.useState(false);
  const available = supportsPush();

  React.useEffect(() => {
    setEnabled(false);
    if (!available || !userId || !isOnline) return;
    let active = true;
    void currentSubscription().then(async (subscription) => {
      const client = getSupabaseClient();
      if (!subscription || !client) return;
      const result = await client.rpc('owns_push_subscription', { p_endpoint: subscription.endpoint });
      if (active) setEnabled(!result.error && result.data === true);
    }).catch(() => undefined);
    return () => { active = false; };
  }, [available, userId, isOnline]);

  if (!available) return null;

  async function togglePush() {
    setBusy(true);
    try {
      if (enabled) {
        await turnOffDevicePush();
        setEnabled(false);
        toast.success('Push notifications disabled on this device.');
        return;
      }
      if (await Notification.requestPermission() !== 'granted') {
        throw new Error('Allow notifications in your browser settings and try again.');
      }
      const client = getSupabaseClient();
      const worker = await navigator.serviceWorker.getRegistration();
      if (!client || !worker?.active) throw new Error('Reload the app to activate notifications.');
      let subscription = await worker.pushManager.getSubscription();
      if (subscription) {
        const ownership = await client.rpc('owns_push_subscription', { p_endpoint: subscription.endpoint });
        if (ownership.error) throw new Error(ownership.error.message);
        if (!ownership.data) {
          await subscription.unsubscribe();
          subscription = null;
        }
      }
      const key = Uint8Array.from(atob(publicKey.replace(/-/g, '+').replace(/_/g, '/')), (char) => char.charCodeAt(0));
      subscription ??= await worker.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
      const { keys, endpoint } = subscription.toJSON();
      const result = await client.rpc('register_push_subscription', {
        p_endpoint: endpoint,
        p_p256dh: keys?.p256dh,
        p_auth: keys?.auth,
      });
      if (result.error) {
        await subscription.unsubscribe();
        throw new Error(result.error.message);
      }
      setEnabled(true);
      toast.success('Push notifications enabled on this device.');
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Could not change push notifications.');
    } finally {
      setBusy(false);
    }
  }

  const label = enabled ? 'Disable push notifications' : 'Enable push notifications';
  return (
    <Button type="button" size="sm" variant="outline" disabled={busy || !isOnline} onClick={() => void togglePush()}
      aria-label={label} title={label} aria-pressed={enabled}>
      {enabled ? <Bell className="h-4 w-4" /> : <BellOff className="h-4 w-4" />}
    </Button>
  );
}
