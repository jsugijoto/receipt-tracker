// Supabase Auth passkeys (beta): discoverable WebAuthn credentials, so
// sign-in needs no email/username, Face ID / Touch ID picks the account.
// Register once while signed in (Settings), then use the Face ID button
// on /login. Project must have Authentication > Passkeys enabled with
// RP ID = the app domain, see README.

export function passkeySupported(): boolean {
  return (
    typeof window !== 'undefined' &&
    'PublicKeyCredential' in window &&
    !!navigator.credentials?.get
  );
}

export function friendlyPasskeyError(err: any): string {
  const code = err?.code || '';
  const msg = String(err?.message || err || '');
  if (code === 'passkey_disabled' || /passkey.*disabled|not enabled/i.test(msg)) {
    return 'Passkeys are not turned on for this app yet. In Supabase: Authentication > Passkeys, enable it, RP ID receipt-tracker-alpha.vercel.app, origin https://receipt-tracker-alpha.vercel.app. Password sign-in still works.';
  }
  if (err?.name === 'NotAllowedError' || /not allowed|cancel/i.test(msg)) {
    return 'Face ID was cancelled or no passkey was found on this device. Register one in Settings while signed in, or use your password.';
  }
  if (code === 'webauthn_credential_exists') {
    return 'This device already has a passkey for your account. Just use Face ID on the login page.';
  }
  if (code === 'too_many_passkeys') {
    return 'Too many passkeys on this account. Delete an old one in Settings first.';
  }
  if (code === 'webauthn_credential_not_found' || code === 'webauthn_verification_failed') {
    return 'That passkey was not recognized. It may have been deleted or made for a different domain. Sign in with your password and register again in Settings.';
  }
  return msg || 'Passkey sign-in failed. Use your password instead.';
}
