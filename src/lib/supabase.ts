/**
 * Supabase client — shared singleton used by all sync logic.
 *
 * The anon key is safe to embed in client-side code (it's a public key).
 * Row Level Security policies control what this key can access.
 */
import { createClient } from '@supabase/supabase-js';
import { nanoid } from 'nanoid';

import { IS_FDF } from './edition';

// The FDF edition must never fall back to the internal project.
if (IS_FDF && (!import.meta.env.VITE_SUPABASE_URL || !import.meta.env.VITE_SUPABASE_ANON_KEY)) {
  throw new Error('FDF edition build is missing VITE_SUPABASE_URL / VITE_SUPABASE_ANON_KEY');
}

const SUPABASE_URL =
  import.meta.env.VITE_SUPABASE_URL || 'https://mhmxlubithnidopmkwgt.supabase.co';
const SUPABASE_ANON_KEY =
  import.meta.env.VITE_SUPABASE_ANON_KEY ||
  'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6Im1obXhsdWJpdGhuaWRvcG1rd2d0Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3NzQ4OTg0NzksImV4cCI6MjA5MDQ3NDQ3OX0.pL-EEzCpcWh8pjCYFRKx_jiSUvfe0JvB2sJD_QaOWwY';

export const supabase = createClient(SUPABASE_URL, SUPABASE_ANON_KEY);

/** Unique ID for this browser tab — used to skip echoed realtime events. */
export const CLIENT_ID = nanoid();
