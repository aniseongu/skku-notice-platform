import type { SupabaseClient } from '@supabase/supabase-js';

// A prevented vite:preloadError can resolve the import with no module.
export async function warmIfCurrent(
  load: () => Promise<{ warmAdmin: (client: SupabaseClient, userId: string) => Promise<void> } | undefined>,
  current: () => boolean, client: SupabaseClient, userId: string,
): Promise<void> {
  try {
    const module = await load();
    if (module && current()) await module.warmAdmin(client, userId);
  } catch {
    // Optional prefetch only. Opening the page still loads it and verifies access.
  }
}

export async function retryFeed<T>(read: () => Promise<T>, current: () => boolean, delay = 1200): Promise<T> {
  try {
    return await read();
  } catch (error) {
    if (!current()) throw error;
    await new Promise(resolve => setTimeout(resolve, delay));
    if (!current()) throw error;
    return read();
  }
}
