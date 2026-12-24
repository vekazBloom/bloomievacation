import { cache } from 'react';
import { unstable_cache } from 'next/cache';
import { createMissingUserRow, readUserProfile } from '@/lib/auth/profile';
import { createClient } from '@/lib/supabase/server';

type DashboardProject = {
  id: string;
  slug: string;
  name: string;
  logo_url: string | null;
  role: 'admin' | 'lead' | 'employee';
};

type DashboardProfile = {
  id: string;
  email: string;
  name: string;
  avatar_url: string | null;
  is_system_admin: boolean;
};

export const getAuthenticatedUser = cache(async () => {
  const supabase = createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();

  return { supabase, user };
});

/** Cache tag used to invalidate the profile when the user updates their info. */
export const USER_PROFILE_CACHE_TAG = 'user-profile';

class MissingProfileError extends Error {}

/**
 * Fetch the user's profile row with a short cross-request cache so repeated
 * navigations don't hit the DB every time. Invalidated on profile updates.
 *
 * Only a row that was found is cached: throwing keeps a missing row (a brand-new user)
 * or a failed read out of the cache.
 */
async function getCachedUserProfile(userId: string) {
  try {
    return await unstable_cache(
      async () => {
        const profile = await readUserProfile(createClient(), userId);
        if (!profile) throw new MissingProfileError();
        return profile;
      },
      [`user-profile-${userId}`],
      { revalidate: 60, tags: [USER_PROFILE_CACHE_TAG, `user-profile-${userId}`] }
    )();
  } catch (error) {
    if (error instanceof MissingProfileError) return null;
    throw error;
  }
}

export const getDashboardSession = cache(async () => {
  const { supabase, user } = await getAuthenticatedUser();
  if (!user) {
    return null;
  }

  // Fetch profile (cross-request cached) and memberships in parallel.
  const [profile, { data: memberships }] = await Promise.all([
    getCachedUserProfile(user.id),
    supabase
      .from('project_members')
      .select('role, projects(id, slug, name, logo_url, is_archived)')
      .eq('user_id', user.id),
  ]);

  if (!profile) {
    await createMissingUserRow(supabase, user);
  }

  const projects =
    (memberships || [])
      .map((membership: { role: DashboardProject['role']; projects: unknown }) => {
        const project = Array.isArray(membership.projects) ? membership.projects[0] : membership.projects;
        if (!project || typeof project !== 'object') {
          return null;
        }

        const record = project as {
          id: string;
          slug: string;
          name: string;
          logo_url: string | null;
          is_archived: boolean;
        };

        if (record.is_archived) {
          return null;
        }

        return {
          id: record.id,
          slug: record.slug,
          name: record.name,
          logo_url: record.logo_url,
          role: membership.role,
        };
      })
      .filter((project): project is DashboardProject => Boolean(project)) || [];

  const profileData: DashboardProfile = profile || {
    id: user.id,
    email: user.email!,
    name: user.email!.split('@')[0],
    avatar_url: null,
    is_system_admin: false,
  };

  return {
    supabase,
    user,
    profile: profileData,
    projects,
  };
});
