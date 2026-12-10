import React from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useLiveQuery } from 'dexie-react-hooks';
import { Archive, BookOpen, CheckCircle2, Download, FileUp, FolderOpen, Pencil, Plus, RotateCcw, Trash2 } from 'lucide-react';
import { toast } from 'sonner';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { AppDialog } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Pagination, usePagination } from '@/components/ui/pagination';
import { offlineDb } from '@/lib/db/dexie';
import { processStaffUploadQueue, saveStaffUpload } from '@/lib/documents/staffUploadQueue';
import { isSupabaseConfigured } from '@/lib/env';
import { getSupabaseClient } from '@/lib/supabase';
import { refreshReactiveQueueCounts } from '@/lib/sync/connectivityMonitor';
import { cn } from '@/lib/utils';
import { useAuthStore } from '@/stores/authStore';
import { useConnectivityStore } from '@/stores/connectivityStore';

interface CourseRow {
  id: string;
  institution_id: string;
  code: string;
  name: string;
  qualification_level: string | null;
  training_hours: number | null;
  is_active: boolean;
  archived_at: string | null;
}

interface InstitutionRow {
  id: string;
  code: string;
  name: string;
}

interface MaterialRow {
  id: string;
  course_id: string;
  title: string;
  description: string | null;
  original_name: string;
  storage_path: string;
  size_bytes: number;
  is_published: boolean;
  created_at: string;
}

const MAX_MATERIAL_BYTES = 20 * 1024 * 1024;

export function CoursesAndMaterialsPage() {
  const profile = useAuthStore((s) => s.profile);
  const activeInstitutionId = useAuthStore((s) => s.activeInstitutionId);
  const isOnline = useConnectivityStore((s) => s.isOnline);
  const queryClient = useQueryClient();

  const isSysAdmin = profile?.role === 'system_administrator';
  const allowedInstitutionIds = React.useMemo(
    () => new Set((profile?.institutions ?? []).map((i) => i.institutionId)),
    [profile?.institutions],
  );

  const canManageMaterials =
    isSysAdmin ||
    profile?.role === 'institutional_administrator' ||
    profile?.role === 'focal_person' ||
    profile?.role === 'trainer';

  const canManageCatalog =
    isSysAdmin ||
    profile?.role === 'institutional_administrator' ||
    profile?.role === 'focal_person' ||
    profile?.role === 'trainer';

  // Only administrators register new course qualifications; trainers manage materials only.
  const canRegisterCourse = isSysAdmin || profile?.role === 'institutional_administrator';

  const [courseFilter, setCourseFilter] = React.useState('');
  const [selectedCourseId, setSelectedCourseId] = React.useState('');
  const [archiveFilter, setArchiveFilter] = React.useState<'active' | 'archived' | 'all'>('active');

  const [newCode, setNewCode] = React.useState('');
  const [newName, setNewName] = React.useState('');
  const [newLevel, setNewLevel] = React.useState('NC II');
  const [newHours, setNewHours] = React.useState('268');
  const [newInstId, setNewInstId] = React.useState('');

  const [materialTitle, setMaterialTitle] = React.useState('');
  const [materialDescription, setMaterialDescription] = React.useState('');
  const [selectedFile, setSelectedFile] = React.useState<File | null>(null);

  const [editingMaterial, setEditingMaterial] = React.useState<MaterialRow | null>(null);
  const [editMatTitle, setEditMatTitle] = React.useState('');
  const [editMatDescription, setEditMatDescription] = React.useState('');
  const [editMatPublished, setEditMatPublished] = React.useState(true);
  const [deletingMaterial, setDeletingMaterial] = React.useState<MaterialRow | null>(null);

  const materialsSectionRef = React.useRef<HTMLDivElement | null>(null);

  const institutionsQuery = useQuery<InstitutionRow[]>({
    queryKey: ['course-institutions'],
    enabled: isSupabaseConfigured && isOnline && Boolean(profile?.id),
    queryFn: async () => {
      const client = getSupabaseClient();
      if (!client) return [];
      const { data, error } = await client
        .from('institutions')
        .select('id, code, name')
        .eq('is_active', true)
        .order('code', { ascending: true })
        .returns<InstitutionRow[]>();
      if (error) throw new Error(error.message);
      return data ?? [];
    },
  });

  const visibleInstitutions = React.useMemo<InstitutionRow[]>(() => {
    const profileInsts: InstitutionRow[] = (profile?.institutions ?? []).map((i) => ({
      id: i.institutionId,
      code: i.code,
      name: i.name,
    }));
    if (!isSysAdmin) {
      return profileInsts;
    }
    return institutionsQuery.data && institutionsQuery.data.length > 0 ? institutionsQuery.data : profileInsts;
  }, [isSysAdmin, profile?.institutions, institutionsQuery.data]);

  const coursesQuery = useQuery<CourseRow[]>({
    queryKey: ['courses-catalog'],
    enabled: isSupabaseConfigured && isOnline && Boolean(profile?.id),
    queryFn: async () => {
      const client = getSupabaseClient();
      if (!client) return [];
      const { data, error } = await client
        .from('courses')
        .select('id, institution_id, code, name, qualification_level, training_hours, is_active, archived_at')
        .order('code', { ascending: true })
        .returns<CourseRow[]>();
      if (error) throw new Error(error.message);
      return data ?? [];
    },
  });

  const materialsQuery = useQuery<MaterialRow[]>({
    queryKey: ['course-materials', selectedCourseId],
    enabled: isSupabaseConfigured && isOnline && Boolean(profile?.id),
    queryFn: async () => {
      const client = getSupabaseClient();
      if (!client) return [];
      let query = client
        .from('course_materials')
        .select('id, course_id, title, description, original_name, storage_path, size_bytes, is_published, created_at')
        .order('created_at', { ascending: false })
        .limit(100);

      if (selectedCourseId) {
        query = query.eq('course_id', selectedCourseId);
      }

      const { data, error } = await query.returns<MaterialRow[]>();
      if (error) throw new Error(error.message);
      return data ?? [];
    },
  });

  const userId = profile?.id;
  React.useEffect(() => {
    if (!userId || !coursesQuery.data) return;
    const syncedAt = new Date().toISOString();
    void offlineDb.cachedCourses
      .bulkPut(
        coursesQuery.data.map((c) => ({
          id: c.id,
          userId,
          institutionId: c.institution_id,
          code: c.code,
          name: c.name,
          qualificationLevel: c.qualification_level,
          trainingHours: c.training_hours,
          isActive: c.is_active,
          archivedAt: c.archived_at,
          syncedAt,
        })),
      )
      .catch(() => undefined);
  }, [userId, coursesQuery.data]);

  React.useEffect(() => {
    if (!userId || !materialsQuery.data) return;
    const syncedAt = new Date().toISOString();
    void offlineDb.cachedMaterials
      .bulkPut(
        materialsQuery.data.map((m) => ({
          id: m.id,
          userId,
          courseId: m.course_id,
          title: m.title,
          description: m.description,
          originalName: m.original_name,
          storagePath: m.storage_path,
          sizeBytes: m.size_bytes,
          isPublished: m.is_published,
          createdAt: m.created_at,
          syncedAt,
        })),
      )
      .catch(() => undefined);
  }, [userId, materialsQuery.data]);

  const cachedCourses = useLiveQuery(() => (userId ? offlineDb.cachedCourses.where('userId').equals(userId).toArray() : []), [userId], []);
  const cachedMaterials = useLiveQuery(() => (userId ? offlineDb.cachedMaterials.where('userId').equals(userId).toArray() : []), [userId], []);
  const savedFiles = useLiveQuery(() => (userId ? offlineDb.cachedMaterialFiles.where('userId').equals(userId).toArray() : []), [userId], []);
  const savedFileIds = new Set(savedFiles.map((f) => f.id));

  const allScopedCourses: CourseRow[] = React.useMemo(() => {
    const raw: CourseRow[] =
      isOnline && coursesQuery.data
        ? coursesQuery.data
        : cachedCourses
            .map((c) => ({
              id: c.id,
              institution_id: c.institutionId,
              code: c.code,
              name: c.name,
              qualification_level: c.qualificationLevel,
              training_hours: c.trainingHours,
              is_active: c.isActive,
              archived_at: c.archivedAt,
            }))
            .sort((a, b) => a.code.localeCompare(b.code));

    if (isSysAdmin) return raw;
    return raw.filter((c) => allowedInstitutionIds.has(c.institution_id));
  }, [isOnline, coursesQuery.data, cachedCourses, isSysAdmin, allowedInstitutionIds]);

  const activeCourseCount = allScopedCourses.filter((c) => !c.archived_at).length;
  const archivedCourseCount = allScopedCourses.filter((c) => Boolean(c.archived_at)).length;

  const courses: CourseRow[] = React.useMemo(() => {
    return allScopedCourses.filter((c) => {
      if (archiveFilter === 'active') return !c.archived_at;
      if (archiveFilter === 'archived') return Boolean(c.archived_at);
      return true;
    });
  }, [allScopedCourses, archiveFilter]);

  const selectedCourse = React.useMemo(
    () => allScopedCourses.find((c) => c.id === selectedCourseId) ?? null,
    [allScopedCourses, selectedCourseId],
  );

  const scopedCourseIds = React.useMemo(() => new Set(allScopedCourses.map((c) => c.id)), [allScopedCourses]);
  const courseById = React.useMemo(() => new Map(allScopedCourses.map((c) => [c.id, c])), [allScopedCourses]);

  const materials: MaterialRow[] = React.useMemo(() => {
    const raw: MaterialRow[] =
      isOnline && materialsQuery.data
        ? materialsQuery.data
        : cachedMaterials
            .map((m) => ({
              id: m.id,
              course_id: m.courseId,
              title: m.title,
              description: m.description,
              original_name: m.originalName,
              storage_path: m.storagePath,
              size_bytes: m.sizeBytes,
              is_published: m.isPublished,
              created_at: m.createdAt,
            }))
            .sort((a, b) => b.created_at.localeCompare(a.created_at));

    return raw.filter((m) => {
      if (!isSysAdmin && !scopedCourseIds.has(m.course_id)) return false;
      if (selectedCourseId && m.course_id !== selectedCourseId) return false;
      return true;
    });
  }, [isOnline, materialsQuery.data, cachedMaterials, isSysAdmin, scopedCourseIds, selectedCourseId]);

  const targetCreateInstId = isSysAdmin
    ? newInstId || activeInstitutionId || visibleInstitutions[0]?.id || ''
    : activeInstitutionId && allowedInstitutionIds.has(activeInstitutionId)
      ? activeInstitutionId
      : visibleInstitutions[0]?.id || '';

  const createCourseMutation = useMutation({
    mutationFn: async () => {
      const client = getSupabaseClient();
      if (!client || !profile) throw new Error('Authenticated session required.');
      if (!canRegisterCourse) throw new Error('Only administrators can register a course qualification.');
      const instId = isSysAdmin
        ? targetCreateInstId
        : (visibleInstitutions.find((i) => i.id === newInstId)?.id ?? targetCreateInstId);
      if (!instId) throw new Error('Select an institution first.');
      if (!isSysAdmin && !allowedInstitutionIds.has(instId)) {
        throw new Error('You can only register courses for your own institution.');
      }
      if (newCode.trim().length < 2 || newName.trim().length < 3) {
        throw new Error('Provide valid qualification code and course name.');
      }
      const hours = Number.parseInt(newHours, 10);
      const { error } = await client.from('courses').insert({
        institution_id: instId,
        code: newCode.trim().toUpperCase(),
        name: newName.trim(),
        qualification_level: newLevel.trim() || 'NC II',
        training_hours: Number.isFinite(hours) && hours > 0 ? hours : null,
        is_active: true,
      });
      if (error) throw new Error(error.message);
    },
    onSuccess: async () => {
      toast.success('Course qualification added to institutional catalog.');
      setNewCode('');
      setNewName('');
      await queryClient.invalidateQueries({ queryKey: ['courses-catalog'] });
    },
    onError: (err: Error) => toast.error(err.message),
  });

  const toggleArchiveCourseMutation = useMutation({
    mutationFn: async (course: CourseRow) => {
      const client = getSupabaseClient();
      if (!client) throw new Error('Supabase client unavailable.');
      const archiving = !course.archived_at;
      const { error } = await client
        .from('courses')
        .update({
          archived_at: archiving ? new Date().toISOString() : null,
          is_active: !archiving,
        })
        .eq('id', course.id);
      if (error) throw new Error(error.message);
      return archiving;
    },
    onSuccess: async (archiving) => {
      toast.success(archiving ? 'Course closed and moved to Archive.' : 'Course reopened and active again.');
      await queryClient.invalidateQueries({ queryKey: ['courses-catalog'] });
    },
    onError: (err: Error) => toast.error(err.message),
  });

  const uploadMutation = useMutation({
    mutationFn: async () => {
      if (!profile) throw new Error('Sign in is required.');
      const course = selectedCourse;
      if (!course) throw new Error('Click a course below (or select one from the list) before uploading materials.');
      if (course.archived_at) throw new Error('Reopen this archived course before uploading new materials.');
      if (!selectedFile) throw new Error('Choose a PDF, DOCX, PPTX, or instructional file (<= 20 MB).');
      const file = selectedFile;
      await saveStaffUpload({
        userId: profile.id,
        kind: 'course_material',
        label: materialTitle.trim() || file.name,
        bucket: 'course-materials',
        buildPath: (id, name) => `${course.institution_id}/${course.id}/${id}_${name}`,
        file,
        maxBytes: MAX_MATERIAL_BYTES,
        table: 'course_materials',
        buildRow: ({ storagePath, name, mime, size }) => ({
          course_id: course.id,
          uploaded_by_user_id: profile.id,
          title: materialTitle.trim() || name,
          description: materialDescription.trim() || null,
          original_name: name,
          storage_path: storagePath,
          mime_type: mime,
          size_bytes: size,
          is_published: true,
        }),
      });
      await refreshReactiveQueueCounts(profile.id);
      if (isOnline) {
        void processStaffUploadQueue(profile.id).then(async (sent) => {
          if (sent > 0) {
            toast.success(`Material uploaded to ${course.code}.`);
            await queryClient.invalidateQueries({ queryKey: ['course-materials'] });
          }
          await refreshReactiveQueueCounts(profile.id);
        });
      }
    },
    onSuccess: () => {
      toast.success(
        isOnline ? 'Saved. Uploading in the background…' : 'Saved on this device. It will be uploaded when you are back online.',
      );
      setMaterialTitle('');
      setMaterialDescription('');
      setSelectedFile(null);
    },
    onError: (err: Error) => toast.error(err.message),
  });

  const editMaterialMutation = useMutation({
    mutationFn: async () => {
      const client = getSupabaseClient();
      if (!client || !editingMaterial || !canManageMaterials) {
        throw new Error('You do not have permission to edit this learning material.');
      }
      if (editMatTitle.trim().length < 2) {
        throw new Error('Provide a module title (at least 2 characters).');
      }
      const { error } = await client
        .from('course_materials')
        .update({
          title: editMatTitle.trim(),
          description: editMatDescription.trim() || null,
          is_published: editMatPublished,
        })
        .eq('id', editingMaterial.id);
      if (error) throw new Error(error.message);
    },
    onSuccess: async () => {
      toast.success('Learning material updated.');
      setEditingMaterial(null);
      await queryClient.invalidateQueries({ queryKey: ['course-materials'] });
    },
    onError: (err: Error) => toast.error(err.message),
  });

  const deleteMaterialMutation = useMutation({
    mutationFn: async (material: MaterialRow) => {
      const client = getSupabaseClient();
      if (!client || !canManageMaterials) {
        throw new Error('You do not have permission to delete this learning material.');
      }
      const { error } = await client.from('course_materials').delete().eq('id', material.id);
      if (error) throw new Error(error.message);
      if (material.storage_path) {
        await client.storage.from('course-materials').remove([material.storage_path]).catch(() => undefined);
      }
      await Promise.all([
        offlineDb.cachedMaterials.delete(material.id).catch(() => undefined),
        offlineDb.cachedMaterialFiles.delete(material.id).catch(() => undefined),
      ]);
    },
    onSuccess: async () => {
      toast.success('Learning material deleted.');
      setDeletingMaterial(null);
      await queryClient.invalidateQueries({ queryKey: ['course-materials'] });
    },
    onError: (err: Error) => toast.error(err.message),
  });

  async function handleSaveOffline(material: MaterialRow) {
    const client = getSupabaseClient();
    if (!client || !userId) return;
    try {
      const { data, error } = await client.storage.from('course-materials').download(material.storage_path);
      if (error || !data) throw new Error(error?.message ?? 'Unable to download the file.');
      await offlineDb.cachedMaterialFiles.put({
        id: material.id,
        userId,
        blob: data,
        mimeType: data.type || 'application/octet-stream',
        originalName: material.original_name,
        sizeBytes: data.size,
        savedAt: new Date().toISOString(),
      });
      toast.success('Saved for offline use.');
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Unable to save the file for offline use.');
    }
  }

  async function handleOpenOffline(material: MaterialRow) {
    const file = await offlineDb.cachedMaterialFiles.get(material.id);
    if (!file) {
      toast.error('This file is not saved on this device yet.');
      return;
    }
    const url = URL.createObjectURL(file.blob);
    const a = document.createElement('a');
    a.href = url;
    a.target = '_blank';
    a.rel = 'noopener';
    a.download = file.originalName;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
  }

  async function handleRemoveOffline(material: MaterialRow) {
    await offlineDb.cachedMaterialFiles.delete(material.id);
    toast.success('Removed from this device.');
  }

  async function handleDownload(material: MaterialRow) {
    const client = getSupabaseClient();
    if (!client) return;
    const { data, error } = await client.storage.from('course-materials').createSignedUrl(material.storage_path, 120);
    if (error || !data?.signedUrl) {
      toast.error(error?.message ?? 'Unable to generate short-lived download URL.');
      return;
    }
    window.open(data.signedUrl, '_blank', 'noopener,noreferrer');
  }

  function handleSelectCourseCard(course: CourseRow) {
    setSelectedCourseId((prev) => (prev === course.id ? '' : course.id));
    if (selectedCourseId !== course.id) {
      materialsSectionRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    }
  }

  const normalizedFilter = courseFilter.trim().toLowerCase();
  const filteredCourses = courses.filter(
    (c) => !normalizedFilter || c.code.toLowerCase().includes(normalizedFilter) || c.name.toLowerCase().includes(normalizedFilter),
  );
  const coursesPagination = usePagination({
    totalRecords: filteredCourses.length,
    initialPageSize: 9,
  });
  const pagedCourses = filteredCourses.slice(coursesPagination.startIndex, coursesPagination.endIndex);

  const filteredMaterials = materials.filter(
    (m) =>
      !normalizedFilter ||
      m.title.toLowerCase().includes(normalizedFilter) ||
      m.original_name.toLowerCase().includes(normalizedFilter),
  );
  const materialsPagination = usePagination({
    totalRecords: filteredMaterials.length,
    initialPageSize: 10,
  });
  const pagedMaterials = filteredMaterials.slice(materialsPagination.startIndex, materialsPagination.endIndex);

  const ownCampusLabel = visibleInstitutions.map((i) => `${i.code} — ${i.name}`).join(', ') || 'Assigned Institution';

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="flex items-center gap-2 text-2xl font-bold text-slate-900">
            <BookOpen className="h-6 w-6 text-teal-700" />
            Courses &amp; Learning Materials
          </h1>
          <p className="text-sm text-slate-500">
            Click any course below to open its learning materials, edit or delete uploaded files, and archive or reopen courses.
          </p>
        </div>
        <Badge variant={canManageCatalog ? 'secondary' : 'info'}>
          {canManageCatalog ? 'Course Setup Enabled' : canManageMaterials ? 'Material Upload Enabled' : 'Learner Course Access'}
        </Badge>
      </div>

      {canRegisterCourse && isSupabaseConfigured && (
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2 text-base">
              <Plus className="h-4 w-4 text-teal-700" /> Register Course Qualification
            </CardTitle>
            {!isSysAdmin && (
              <CardDescription>
                New courses are registered under your assigned institution ({ownCampusLabel}).
              </CardDescription>
            )}
          </CardHeader>
          <CardContent className="grid gap-3 md:grid-cols-5">
            <div className="space-y-1">
              <Label htmlFor="course_inst">Institution</Label>
              {isSysAdmin || visibleInstitutions.length > 1 ? (
                <select
                  id="course_inst"
                  value={targetCreateInstId}
                  onChange={(e) => setNewInstId(e.target.value)}
                  className="h-9 w-full rounded-lg border border-slate-300 bg-white px-2 text-sm"
                >
                  {visibleInstitutions.map((inst) => (
                    <option key={inst.id} value={inst.id}>
                      {inst.code} — {inst.name}
                    </option>
                  ))}
                </select>
              ) : (
                <Input
                  id="course_inst"
                  readOnly
                  value={ownCampusLabel}
                  className="h-9 bg-slate-100 text-slate-700"
                />
              )}
            </div>
            <div className="space-y-1">
              <Label htmlFor="course_code">Code</Label>
              <Input id="course_code" value={newCode} onChange={(e) => setNewCode(e.target.value)} placeholder="EIM-NCII" />
            </div>
            <div className="space-y-1 md:col-span-2">
              <Label htmlFor="course_name">Qualification Title</Label>
              <Input id="course_name" value={newName} onChange={(e) => setNewName(e.target.value)} placeholder="Electrical Installation & Maintenance NC II" />
            </div>
            <div className="grid grid-cols-2 gap-2">
              <div className="space-y-1">
                <Label htmlFor="course_level">Level</Label>
                <Input id="course_level" value={newLevel} onChange={(e) => setNewLevel(e.target.value)} />
              </div>
              <div className="space-y-1">
                <Label htmlFor="course_hours">Hours</Label>
                <Input id="course_hours" type="number" min={1} value={newHours} onChange={(e) => setNewHours(e.target.value)} />
              </div>
            </div>
            <div className="md:col-span-5">
              <Button type="button" size="sm" variant="secondary" disabled={createCourseMutation.isPending || !isOnline} onClick={() => createCourseMutation.mutate()}>
                Add Course Qualification
              </Button>
            </div>
          </CardContent>
        </Card>
      )}

      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-base">
            <FileUp className="h-4 w-4 text-teal-700" /> Catalog &amp; Private Bucket <code className="rounded bg-slate-100 px-1">course-materials</code>
          </CardTitle>
          <CardDescription>
            Click a course card below to open its learning materials and upload directly into that course.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="flex flex-wrap items-center gap-3">
            <Input
              type="search"
              value={courseFilter}
              onChange={(e) => setCourseFilter(e.target.value)}
              placeholder="Filter programs or instructional modules..."
              className="max-w-md"
            />
            <select
              aria-label="Filter by course"
              value={selectedCourseId}
              onChange={(e) => setSelectedCourseId(e.target.value)}
              className="h-10 rounded-lg border border-slate-300 bg-white px-3 text-sm"
            >
              <option value="">All Authorized Courses</option>
              {allScopedCourses.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.code} — {c.name}{c.archived_at ? ' (Archived)' : ''}
                </option>
              ))}
            </select>
            {canManageCatalog && (
              <div className="flex flex-wrap gap-1.5" role="group" aria-label="Course archive filter">
                <Button
                  type="button"
                  size="sm"
                  variant={archiveFilter === 'active' ? 'secondary' : 'outline'}
                  onClick={() => setArchiveFilter('active')}
                >
                  Active ({activeCourseCount})
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant={archiveFilter === 'archived' ? 'secondary' : 'outline'}
                  onClick={() => setArchiveFilter('archived')}
                >
                  Archived ({archivedCourseCount})
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant={archiveFilter === 'all' ? 'secondary' : 'outline'}
                  onClick={() => setArchiveFilter('all')}
                >
                  All ({allScopedCourses.length})
                </Button>
              </div>
            )}
          </div>

          {canManageMaterials && isSupabaseConfigured && (
            <div className="space-y-3 rounded-xl border border-slate-200 bg-slate-50 p-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="text-xs font-semibold text-slate-700">
                  {selectedCourse ? (
                    <>
                      Upload target course:{' '}
                      <span className="text-teal-800">
                        {selectedCourse.code} — {selectedCourse.name}
                      </span>
                    </>
                  ) : (
                    <span className="text-amber-800">
                      Click a course card below (or select one above) to choose which course receives the uploaded material.
                    </span>
                  )}
                </p>
                {selectedCourse && (
                  <Button type="button" size="sm" variant="ghost" onClick={() => setSelectedCourseId('')}>
                    Show All Courses
                  </Button>
                )}
              </div>
              <div className="grid gap-3 md:grid-cols-4">
                <div className="space-y-1">
                  <Label htmlFor="material_title">Module Title</Label>
                  <Input
                    id="material_title"
                    placeholder="e.g., CBLM Unit 1: Workplace Safety"
                    value={materialTitle}
                    onChange={(e) => setMaterialTitle(e.target.value)}
                  />
                </div>
                <div className="space-y-1">
                  <Label htmlFor="material_desc">Description (optional)</Label>
                  <Input
                    id="material_desc"
                    placeholder="Short notes for trainees"
                    value={materialDescription}
                    onChange={(e) => setMaterialDescription(e.target.value)}
                  />
                </div>
                <div className="space-y-1">
                  <Label htmlFor="material_file">Instructional File (&lt;= 20 MB)</Label>
                  <Input
                    id="material_file"
                    type="file"
                    onChange={(e) => setSelectedFile(e.target.files?.[0] ?? null)}
                  />
                </div>
                <div className="flex items-end">
                  <Button
                    type="button"
                    size="sm"
                    disabled={uploadMutation.isPending || !selectedCourse}
                    onClick={() => uploadMutation.mutate()}
                  >
                    {uploadMutation.isPending ? 'Saving...' : isOnline ? 'Upload Material' : 'Save for upload'}
                  </Button>
                </div>
              </div>
            </div>
          )}

          {filteredCourses.length > 0 ? (
            <div className="space-y-3">
              <div className="grid gap-3 md:grid-cols-3">
                {pagedCourses.map((c) => {
                  const isSelected = selectedCourseId === c.id;
                  return (
                    <article
                      key={c.id}
                      className={cn(
                        'flex flex-col justify-between rounded-xl border p-3 text-sm transition',
                        isSelected
                          ? 'border-teal-600 bg-teal-50/50 ring-2 ring-teal-500/20'
                          : 'border-slate-200 bg-white hover:border-teal-300',
                      )}
                    >
                      <button
                        type="button"
                        onClick={() => handleSelectCourseCard(c)}
                        className="w-full text-left focus-visible:outline-none"
                        aria-pressed={isSelected}
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="font-semibold text-teal-800">{c.code}</span>
                          <div className="flex flex-wrap items-center gap-1.5">
                            <Badge variant="secondary">{c.qualification_level ?? 'TESDA'}</Badge>
                            {c.archived_at && <Badge variant="warning">Archived</Badge>}
                            {isSelected && <Badge variant="success">Open</Badge>}
                          </div>
                        </div>
                        <p className="mt-1 font-medium text-slate-900">{c.name}</p>
                        <p className="mt-1 text-xs text-slate-500">
                          {c.training_hours ? `${c.training_hours} training hours` : 'Hours defined per curriculum'}
                        </p>
                      </button>

                      <div className="mt-2.5 flex flex-wrap items-center justify-between gap-1.5 border-t border-slate-100 pt-2">
                        <Button
                          type="button"
                          size="sm"
                          variant={isSelected ? 'secondary' : 'ghost'}
                          className="h-7 px-2 text-xs"
                          onClick={() => handleSelectCourseCard(c)}
                        >
                          <FolderOpen className="h-3 w-3" /> {isSelected ? 'Viewing Materials' : 'Open Materials'}
                        </Button>
                        {canManageCatalog && isOnline && (
                          <Button
                            type="button"
                            size="sm"
                            variant="ghost"
                            className="h-7 px-2 text-xs"
                            disabled={toggleArchiveCourseMutation.isPending}
                            onClick={() => toggleArchiveCourseMutation.mutate(c)}
                          >
                            {c.archived_at ? (
                              <>
                                <RotateCcw className="h-3 w-3" /> Reopen Course
                              </>
                            ) : (
                              <>
                                <Archive className="h-3 w-3" /> Archive Course
                              </>
                            )}
                          </Button>
                        )}
                      </div>
                    </article>
                  );
                })}
              </div>

              <div className="border-t border-slate-100 pt-3">
                <Pagination
                  currentPage={coursesPagination.currentPage}
                  totalPages={coursesPagination.totalPages}
                  totalRecords={filteredCourses.length}
                  pageSize={coursesPagination.pageSize}
                  onPageChange={coursesPagination.goToPage}
                  onPageSizeChange={coursesPagination.setPageSize}
                />
              </div>
            </div>
          ) : (
            <p className="rounded-lg border border-dashed border-slate-200 p-4 text-center text-xs text-slate-500">
              {archiveFilter === 'archived'
                ? 'No archived courses.'
                : 'No courses match this filter.'}
            </p>
          )}

          <div ref={materialsSectionRef} className="space-y-3 border-t border-slate-200 pt-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h2 className="text-sm font-semibold text-slate-900">
                {selectedCourse
                  ? `Learning Materials for ${selectedCourse.code} — ${selectedCourse.name} (${filteredMaterials.length})`
                  : `All Learning Materials (${filteredMaterials.length})`}
              </h2>
              {selectedCourse && (
                <Button type="button" size="sm" variant="outline" onClick={() => setSelectedCourseId('')}>
                  Show All Courses
                </Button>
              )}
            </div>

            {filteredMaterials.length === 0 ? (
              <p className="text-sm text-slate-500">
                {isSupabaseConfigured
                  ? selectedCourse
                    ? `No learning materials uploaded yet for ${selectedCourse.code}.`
                    : 'No published course materials match the active course filter.'
                  : 'Connect Supabase PostgreSQL & Storage to list and download course materials.'}
              </p>
            ) : (
              <div className="space-y-3">
                <div className="space-y-2">
                  {pagedMaterials.map((m) => {
                    const matCourse = courseById.get(m.course_id);
                    return (
                      <div
                        key={m.id}
                        className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-slate-200 px-3 py-2.5 text-sm"
                      >
                        <div className="min-w-0 flex-1">
                          <div className="flex flex-wrap items-center gap-2">
                            <p className="font-medium text-slate-900">{m.title}</p>
                            {matCourse && !selectedCourse && (
                              <Badge variant="outline" className="text-[11px]">
                                {matCourse.code}
                              </Badge>
                            )}
                            {!m.is_published && <Badge variant="warning">Hidden</Badge>}
                          </div>
                          {m.description && <p className="mt-0.5 text-xs text-slate-600">{m.description}</p>}
                          <p className="text-xs text-slate-500">
                            {m.original_name} • {(m.size_bytes / 1024).toFixed(1)} KB
                          </p>
                        </div>
                        <div className="flex flex-wrap items-center gap-1.5">
                          {savedFileIds.has(m.id) ? (
                            <>
                              <span className="inline-flex items-center gap-1 text-[11px] font-semibold text-emerald-700">
                                <CheckCircle2 className="h-3.5 w-3.5" /> Available offline
                              </span>
                              <Button type="button" size="sm" variant="outline" onClick={() => void handleOpenOffline(m)}>
                                <Download className="h-3.5 w-3.5" /> Open
                              </Button>
                              <Button type="button" size="sm" variant="ghost" onClick={() => void handleRemoveOffline(m)} aria-label="Remove from this device">
                                <Trash2 className="h-3.5 w-3.5" />
                              </Button>
                            </>
                          ) : (
                            <>
                              {isOnline && (
                                <Button type="button" size="sm" variant="outline" onClick={() => void handleDownload(m)}>
                                  <Download className="h-3.5 w-3.5" /> Download
                                </Button>
                              )}
                              {isOnline && (
                                <Button type="button" size="sm" variant="secondary" onClick={() => void handleSaveOffline(m)}>
                                  Save for offline use
                                </Button>
                              )}
                              {!isOnline && <span className="text-[11px] text-slate-500">Not saved offline</span>}
                            </>
                          )}
                          {canManageMaterials && isOnline && isSupabaseConfigured && (
                            <>
                              <Button
                                type="button"
                                size="sm"
                                variant="outline"
                                onClick={() => {
                                  setEditingMaterial(m);
                                  setEditMatTitle(m.title);
                                  setEditMatDescription(m.description ?? '');
                                  setEditMatPublished(m.is_published);
                                }}
                              >
                                <Pencil className="h-3.5 w-3.5" /> Edit
                              </Button>
                              <Button
                                type="button"
                                size="sm"
                                variant="ghost"
                                className="text-red-700 hover:bg-red-50 hover:text-red-800"
                                onClick={() => setDeletingMaterial(m)}
                              >
                                <Trash2 className="h-3.5 w-3.5" /> Delete
                              </Button>
                            </>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>

                <div className="mt-4 border-t border-slate-100 pt-4">
                  <Pagination
                    currentPage={materialsPagination.currentPage}
                    totalPages={materialsPagination.totalPages}
                    totalRecords={filteredMaterials.length}
                    pageSize={materialsPagination.pageSize}
                    onPageChange={materialsPagination.goToPage}
                    onPageSizeChange={materialsPagination.setPageSize}
                  />
                </div>
              </div>
            )}
          </div>
        </CardContent>
      </Card>

      <AppDialog
        open={Boolean(editingMaterial)}
        onOpenChange={(open) => !editMaterialMutation.isPending && !open && setEditingMaterial(null)}
        title="Edit Learning Material"
        description={editingMaterial ? editingMaterial.original_name : undefined}
        footer={
          <>
            <Button type="button" variant="outline" onClick={() => setEditingMaterial(null)} disabled={editMaterialMutation.isPending}>
              Cancel
            </Button>
            <Button type="button" variant="secondary" onClick={() => editMaterialMutation.mutate()} disabled={editMaterialMutation.isPending}>
              {editMaterialMutation.isPending ? 'Saving…' : 'Save Changes'}
            </Button>
          </>
        }
      >
        <div className="space-y-3.5">
          <div className="space-y-1">
            <Label htmlFor="edit_mat_title">Module Title</Label>
            <Input id="edit_mat_title" value={editMatTitle} onChange={(e) => setEditMatTitle(e.target.value)} />
          </div>
          <div className="space-y-1">
            <Label htmlFor="edit_mat_desc">Description (optional)</Label>
            <Input id="edit_mat_desc" value={editMatDescription} onChange={(e) => setEditMatDescription(e.target.value)} />
          </div>
          <label className="flex cursor-pointer items-center gap-2 text-sm text-slate-700">
            <input type="checkbox" checked={editMatPublished} onChange={(e) => setEditMatPublished(e.target.checked)} />
            <span>Visible to trainees (Published)</span>
          </label>
        </div>
      </AppDialog>

      <AppDialog
        open={Boolean(deletingMaterial)}
        onOpenChange={(open) => !deleteMaterialMutation.isPending && !open && setDeletingMaterial(null)}
        title="Delete learning material?"
        description={deletingMaterial ? `"${deletingMaterial.title}" (${deletingMaterial.original_name}) will be permanently deleted.` : undefined}
        footer={
          <>
            <Button type="button" variant="outline" onClick={() => setDeletingMaterial(null)} disabled={deleteMaterialMutation.isPending}>
              Cancel
            </Button>
            <Button
              type="button"
              variant="destructive"
              disabled={deleteMaterialMutation.isPending}
              onClick={() => deletingMaterial && deleteMaterialMutation.mutate(deletingMaterial)}
            >
              {deleteMaterialMutation.isPending ? 'Deleting…' : 'Delete Material'}
            </Button>
          </>
        }
      />
    </div>
  );
}
