import { expect, test } from 'bun:test';
import { appReturnPath } from './auth-return';
test('pairing target survives onboarding and rejects external destinations', () => {
  expect(appReturnPath('/app/settings?pair=ABC123')).toBe('/app/settings?pair=ABC123');
  expect(appReturnPath('/connect/mac?code=ABC123')).toBe('/connect/mac?code=ABC123');
  expect(
    appReturnPath(
      '/connect/mac?code=ABC123&__clerk_handshake=hs&__clerk_handshake_nonce=nonce&__clerk_db_jwt=db&__clerk_synced=true&__clerk_hs_reason=r&__clerk_help=1&__clerk_redirect_url=%2Fapp&__clerk_status=ok',
    ),
  ).toBe('/connect/mac?code=ABC123');
  expect(
    appReturnPath(
      '/connect/mcp?client_id=c&state=s&__clerk_handshake_nonce=stale',
    ),
  ).toBe('/connect/mcp?client_id=c&state=s');
  expect(appReturnPath('/connect/mcp?client_id=c&state=s')).toBe('/connect/mcp?client_id=c&state=s');
  expect(appReturnPath('/connect/other')).toBe('/app');
  expect(appReturnPath('/connect/mcpx')).toBe('/app');
  expect(appReturnPath('/connect/mcp/extra')).toBe('/app');
  for (const value of ['//evil.example/app', '/\\evil.example/app', 'https://evil.example/app', '/onboarding', '/application', '/app/../../sign-in', '/app\n//evil']) {
    expect(appReturnPath(value)).toBe('/app');
  }
});
