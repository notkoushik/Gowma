const database = new URL(process.env.DATABASE_URL || "postgresql://invalid")
if (!['127.0.0.1', 'localhost', '[::1]'].includes(database.hostname) ||
    !/^[a-z0-9_]+_test$/i.test(database.searchParams.get('schema') || '')) {
  throw new Error('Integration tests require a disposable local PostgreSQL schema ending in _test')
}

process.env.NODE_ENV = 'test'
process.env.GOMAA_PAYOUT_MODE = 'sandbox'
process.env.GOMAA_PAYOUT_PROVIDER_ENABLED = 'false'
process.env.RAZORPAY_KEY_ID = 'rzp_test_gomaa_synthetic'
process.env.RAZORPAY_KEY_SECRET = 'gomaa_test_secret_2026'
for (const key of [
  'MSG91_AUTH_KEY', 'FAST2SMS_API_KEY', 'TWILIO_ACCOUNT_SID', 'TWILIO_AUTH_TOKEN',
  'RESEND_API_KEY', 'GMAIL_USER', 'GMAIL_APP_PASSWORD',
]) process.env[key] = ''

globalThis.fetch = async (input) => {
  if (String(input).startsWith('https://router.project-osrm.org/')) {
    return Response.json({
      code: 'Ok',
      routes: [{ distance: 5000, duration: 600, geometry: { coordinates: [[78.486, 17.385], [78.45, 17.385]] } }],
    })
  }
  return new Response(null, { status: 503 })
}
