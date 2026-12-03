import React from 'react';
import { ArrowRightLeft } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { getSupabaseClient } from '@/lib/supabase';

/** System Administrator: move an account (staff or trainee) to another institution, for example BST to MIF. */
export function MoveAccountCard({ institutions, disabled }: { institutions: Array<{ id: string; code: string; name: string }>; disabled?: boolean }) {
  const [email, setEmail] = React.useState('');
  const [target, setTarget] = React.useState('');
  const [busy, setBusy] = React.useState(false);
  const chosen = target || institutions[0]?.id || '';

  async function move() {
    const client = getSupabaseClient();
    if (!client) return;
    const clean = email.trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(clean)) {
      toast.error('Enter the email address of the account.');
      return;
    }
    setBusy(true);
    try {
      const found = await client.from('profiles').select('id, full_name').eq('email', clean).maybeSingle<{ id: string; full_name: string }>();
      if (found.error || !found.data) {
        toast.error('No account with that email was found.');
        return;
      }
      const result = await client.rpc('admin_set_user_institution', { p_user_id: found.data.id, p_institution_id: chosen });
      if (result.error) {
        toast.error(result.error.message);
        return;
      }
      const inst = institutions.find((i) => i.id === chosen);
      toast.success(`${found.data.full_name} now belongs to ${inst?.code ?? 'the institution'}. They need to sign in again.`);
      setEmail('');
    } finally {
      setBusy(false);
    }
  }

  return (
    <section aria-label="Move an account" className="space-y-3 rounded-2xl border border-slate-200 bg-white p-4 shadow-sm">
      <h2 className="flex items-center gap-2 text-base font-semibold text-slate-900">
        <ArrowRightLeft className="h-4 w-4 text-teal-700" /> Move an account to another institution
      </h2>
      <p className="text-sm text-slate-600">For example, move an Institutional Administrator from BST to MIF. Only the System Administrator can do this.</p>
      <div className="grid gap-3 sm:grid-cols-[1fr_auto_auto] sm:items-end">
        <div className="space-y-1">
          <Label htmlFor="move_email">Account email</Label>
          <Input id="move_email" type="email" value={email} onChange={(e) => setEmail(e.target.value)} placeholder="name@example.com" className="h-11 text-base sm:h-10 sm:text-sm" />
        </div>
        <div className="space-y-1">
          <Label htmlFor="move_target">Move to</Label>
          <select id="move_target" value={chosen} onChange={(e) => setTarget(e.target.value)} className="h-11 w-full rounded-lg border border-slate-300 bg-white px-3 text-base sm:h-10 sm:text-sm">
            {institutions.map((i) => (
              <option key={i.id} value={i.id}>
                {i.code} — {i.name}
              </option>
            ))}
          </select>
        </div>
        <Button type="button" variant="secondary" disabled={disabled || busy || !chosen} onClick={() => void move()}>
          {busy ? 'Moving…' : 'Move account'}
        </Button>
      </div>
    </section>
  );
}
