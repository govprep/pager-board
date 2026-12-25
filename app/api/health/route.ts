import { supabase } from "@/lib/supabase";
import { requireAdmin } from "@/lib/health-auth";
import { makeHealthHandler } from "@/lib/health-handler";

export const dynamic = "force-dynamic";

// GET /api/health -> feeder, source and push health. Admin devices only.
export const GET = makeHealthHandler(requireAdmin, supabase);
