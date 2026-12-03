import React from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Award, Plus, Trash2 } from 'lucide-react';
import { toast } from 'sonner';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { isSupabaseConfigured } from '@/lib/env';
import { getSupabaseClient } from '@/lib/supabase';
import { useAuthStore } from '@/stores/authStore';
import { useConnectivityStore } from '@/stores/connectivityStore';

interface PackageRow {
  id: string;
  institution_id: string;
  name: string;
  description: string | null;
  is_active: boolean;
}

/**
 * Each institution sets up the scholarship packages it offers. Only these appear in the trainee's
 * registration form, so trainees do not get confused.
 */
export function ScholarshipPackagesPage() {
  const profile = useAuthStore((s) => s.profile);
  const isOnline = useConnectivityStore((s) => s.isOnline);
  const queryClient = useQueryClient();
  const campuses = profile?.institutions ?? [];
  const [campusId, setCampusId] = React.useState('');
  const activeCampus = campusId || campuses[0]?.institutionId || '';
  const [name, setName] = React.useState('');
  const [description, setDescription] = React.useState('');

  const packagesQuery = useQuery<PackageRow[]>({
    queryKey: ['scholarship-packages', activeCampus],
    enabled: isSupabaseConfigured && Boolean(activeCampus),
    queryFn: async () => {
      const client = getSupabaseClient();
      if (!client) return [];
      const { data, error } = await client
        .from('scholarship_packages')
        .select('id, institution_id, name, description, is_active')
        .eq('institution_id', activeCampus)
        .order('name')
        .returns<PackageRow[]>();
      if (error) throw new Error(error.message);
      return data ?? [];
    },
  });

  const refresh = () => queryClient.invalidateQueries({ queryKey: ['scholarship-packages'] });

  const addMutation = useMutation({
    mutationFn: async () => {
      const client = getSupabaseClient();
      if (!client || !profile) throw new Error('Sign in to continue.');
      if (name.trim().length < 2) throw new Error('Enter the package name, for example STEP or TWSP.');
      const { error } = await client.from('scholarship_packages').insert({
        institution_id: activeCampus,
        name: name.trim(),
        description: description.trim() || null,
        created_by_user_id: profile.id,
      });
      if (error) throw new Error(/duplicate/i.test(error.message) ? 'This package already exists for this institution.' : error.message);
    },
    onSuccess: async () => {
      toast.success('Scholarship package added. Trainees can now pick it in the registration form.');
      setName('');
      setDescription('');
      await refresh();
    },
    onError: (err: Error) => toast.error(err.message),
  });

  const toggleMutation = useMutation({
    mutationFn: async (pkg: PackageRow) => {
      const client = getSupabaseClient();
      if (!client) throw new Error('Sign in to continue.');
      const { error } = await client.from('scholarship_packages').update({ is_active: !pkg.is_active }).eq('id', pkg.id);
      if (error) throw new Error(error.message);
    },
    onSuccess: () => refresh(),
    onError: (err: Error) => toast.error(err.message),
  });

  const removeMutation = useMutation({
    mutationFn: async (pkg: PackageRow) => {
      const client = getSupabaseClient();
      if (!client) throw new Error('Sign in to continue.');
      const { error } = await client.from('scholarship_packages').delete().eq('id', pkg.id);
      if (error) throw new Error(error.message);
    },
    onSuccess: async () => {
      toast.success('Package removed.');
      await refresh();
    },
    onError: (err: Error) => toast.error(err.message),
  });

  const rows = packagesQuery.data ?? [];

  return (
    <div className="mx-auto max-w-3xl space-y-5 pb-6">
      <div>
        <h1 className="flex items-center gap-2 text-xl font-bold text-slate-900 sm:text-2xl">
          <Award className="h-6 w-6 text-teal-700" /> Scholarship Packages
        </h1>
        <p className="mt-1 text-sm text-slate-600">
          Add the packages your institution offers (for example STEP, TWSP, PESFA). Only these appear in the trainee&apos;s registration form. Tip: post an announcement so trainees know which packages are available.
        </p>
      </div>

      {campuses.length > 1 && (
        <div className="space-y-1">
          <Label htmlFor="pkg_campus">Institution</Label>
          <select id="pkg_campus" value={activeCampus} onChange={(e) => setCampusId(e.target.value)} className="h-10 w-full rounded-lg border border-slate-300 bg-white px-3 text-sm">
            {campuses.map((c) => (
              <option key={c.institutionId} value={c.institutionId}>
                {c.code} — {c.name}
              </option>
            ))}
          </select>
        </div>
      )}

      <section className="space-y-3 rounded-2xl border border-slate-200 bg-white p-4 shadow-sm" aria-label="Add a package">
        <div className="grid gap-3 sm:grid-cols-2">
          <div className="space-y-1">
            <Label htmlFor="pkg_name">Package name</Label>
            <Input id="pkg_name" value={name} onChange={(e) => setName(e.target.value)} placeholder="STEP" className="h-11 text-base sm:h-10 sm:text-sm" />
          </div>
          <div className="space-y-1">
            <Label htmlFor="pkg_desc">Short description (optional)</Label>
            <Input id="pkg_desc" value={description} onChange={(e) => setDescription(e.target.value)} placeholder="Special Training for Employment Program" className="h-11 text-base sm:h-10 sm:text-sm" />
          </div>
        </div>
        <Button type="button" variant="secondary" disabled={!isOnline || addMutation.isPending || !activeCampus} onClick={() => addMutation.mutate()}>
          <Plus className="h-4 w-4" /> Add package
        </Button>
      </section>

      {packagesQuery.isError && <p role="alert" className="text-sm text-red-700">{packagesQuery.error.message}</p>}
      {rows.length === 0 && !packagesQuery.isLoading ? (
        <p className="rounded-xl border border-dashed border-slate-300 p-6 text-center text-sm text-slate-500">
          No packages yet. Until you add some, trainees type the package name themselves.
        </p>
      ) : (
        <ul className="space-y-2">
          {rows.map((pkg) => (
            <li key={pkg.id} className="flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-slate-200 bg-white p-3.5 shadow-sm">
              <div className="min-w-0">
                <p className="text-sm font-semibold text-slate-900">{pkg.name}</p>
                {pkg.description && <p className="text-xs text-slate-500">{pkg.description}</p>}
              </div>
              <div className="flex items-center gap-2">
                <Badge variant={pkg.is_active ? 'success' : 'secondary'}>{pkg.is_active ? 'Shown to trainees' : 'Hidden'}</Badge>
                <Button type="button" size="sm" variant="outline" disabled={!isOnline || toggleMutation.isPending} onClick={() => toggleMutation.mutate(pkg)}>
                  {pkg.is_active ? 'Hide' : 'Show'}
                </Button>
                <Button type="button" size="sm" variant="ghost" className="text-red-700 hover:bg-red-50" disabled={!isOnline || removeMutation.isPending} onClick={() => removeMutation.mutate(pkg)}>
                  <Trash2 className="h-3.5 w-3.5" /> Remove
                </Button>
              </div>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
