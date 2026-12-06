export default async function handler(req, res) {
  if (req.method !== 'GET') {
    return res.status(405).json({ ok: false, error: 'Method not allowed' });
  }

  const supabaseUrl =
    process.env.SUPABASE_URL ||
    process.env.NEXT_PUBLIC_SUPABASE_URL ||
    '';

  const supabaseKey =
    process.env.SUPABASE_ANON_KEY ||
    process.env.SUPABASE_PUBLISHABLE_KEY ||
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ||
    process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY ||
    '';

  const defaultVenueId = process.env.DEFAULT_VENUE_ID || '';

  return res.status(200).json({
    ok: true,
    supabaseUrl: supabaseUrl.trim(),
    supabaseKey: supabaseKey.trim(),
    defaultVenueId: defaultVenueId.trim()
  });
}
