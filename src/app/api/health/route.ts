import { supabase } from '@/lib/supabase';

export async function GET() {
  const { count, error } = await supabase
    .from('buildings')
    .select('*', { count: 'exact', head: true });

  if (error) {
    return Response.json(
      { connected: false },
      { status: 500 }
    );
  }

  return Response.json({
    connected: true,
    buildings: count,
  });
}