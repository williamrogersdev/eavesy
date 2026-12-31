#!/usr/bin/env node
// Test accounts on the live service, and approving a sign-in with one of them
// (docs/TESTING-ENVIRONMENTS.md). It works on the live database with Cloudflare
// access, so the site has no test sign-in of its own, and no password exists.
//
//   scripts/cf node scripts/test-accounts.mjs <command>     where the Cloudflare token is
//   node scripts/test-accounts.mjs --print <command>        prints the same as code for the
//                                                           Cloudflare connector's `execute`
//
//   setup                                       make the accounts, their team and shared project (safe to repeat)
//   approve-mac <code> [account]                approve the Mac app's sign-in (/connect/mac?code=…)
//   approve-computer <code> [account] [access]  allow a `connect.sh` request (/connect/computer?code=…);
//                                               name=<computer's name> works in place of the code
//   list                                        what is signed in to each account
//   sign-out <account>                          end every sign-in, key and uncollected approval of one account
import { pathToFileURL } from 'node:url';

/**
 * Self-contained: `--print` sends this function's own source to the connector.
 * `cloudflare.request` is the connector's, or the fetch below. Every write names one of the accounts here,
 * so it can't sign anything in to a real person's account.
 * @param {{ request(options: { method: string, path: string, query?: Record<string, string>, body?: unknown }): Promise<any> }} cloudflare
 * @param {string} accountId
 * @param {string[]} argv
 * @returns {Promise<any>}
 */
export async function testAccounts(cloudflare, accountId, argv) {
  const ACCOUNTS = { solo: 'Test Solo', lead: 'Test Lead', mate: 'Test Mate' };
  const TEAM = 'team_test_shared';
  const PROJECT = 'folder_test_shared';
  const [command, ...rest] = argv;
  const now = Date.now();

  const found = await cloudflare.request({ method: 'GET', path: `/accounts/${accountId}/d1/database`, query: { name: 'eavesy' } });
  const database = found.result.find((one) => one.name === 'eavesy');
  if (!database) throw new Error('No database called eavesy in this Cloudflare account.');
  const sql = async (statement, ...params) =>
    (await cloudflare.request({ method: 'POST', path: `/accounts/${accountId}/d1/database/${database.uuid}/query`, body: { sql: statement, params } })).result[0].results;

  const userId = (account) => {
    if (!Object.hasOwn(ACCOUNTS, account)) throw new Error(`Unknown test account "${account}". There are: ${Object.keys(ACCOUNTS).join(', ')}.`);
    return `user_test_${account}`;
  };
  const existing = async (account) => {
    const id = userId(account);
    if (!(await sql('SELECT id FROM users WHERE id = ?', id)).length) throw new Error('The test accounts are not there yet. Run setup first.');
    return id;
  };
  const hash = async (text) =>
    Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))), (byte) => byte.toString(16).padStart(2, '0')).join('');
  const random = () => Array.from(crypto.getRandomValues(new Uint8Array(32)), (byte) => byte.toString(16).padStart(2, '0')).join('');
  const plainCode = (code) => {
    // The whole link works too.
    const plain = (/[?&]code=([^&]+)/.exec(code ?? '')?.[1] ?? code ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');
    if (plain.length !== 8) throw new Error('Give the 8-character code from the sign-in link.');
    return plain;
  };

  if (command === 'setup') {
    for (const [account, name] of Object.entries(ACCOUNTS)) {
      // No Clerk user, so nobody can sign in on the website as one. No email is ever sent to `.invalid`.
      await sql(
        `INSERT OR IGNORE INTO users (id, email, display_name, default_transcription_engine, default_language, email_recaps, is_anonymous, onboarding_completed_at, created_at, updated_at)
         VALUES (?, ?, ?, 'whisper', 'auto', 0, 0, ?, ?, ?)`,
        userId(account), `${account}@test.eavesy.invalid`, name, now, now, now,
      );
    }
    await sql('INSERT OR IGNORE INTO teams (id, name, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?)', TEAM, 'Test team', userId('lead'), now, now);
    await sql('INSERT OR IGNORE INTO folders (id, user_id, name, created_at, updated_at) VALUES (?, ?, ?, ?, ?)', PROJECT, userId('lead'), 'Test shared project', now, now);
    for (const [account, teamRole, projectRole] of [['lead', 'owner', 'manage'], ['mate', 'member', 'work']]) {
      await sql('INSERT OR IGNORE INTO team_members (team_id, user_id, role, created_at) VALUES (?, ?, ?, ?)', TEAM, userId(account), teamRole, now);
      await sql('INSERT OR IGNORE INTO project_members (folder_id, user_id, team_id, role, created_at) VALUES (?, ?, ?, ?, ?)', PROJECT, userId(account), TEAM, projectRole, now);
    }
    return { ready: Object.keys(ACCOUNTS) };
  }

  if (command === 'approve-mac') {
    // As POST /api/devices/pair does with a code (web/src/routes/api/devices/pair.ts, web/src/server/pair-device.ts).
    const codeHash = await hash(plainCode(rest[0]));
    const user = await existing(rest[1] ?? 'solo');
    const [asked] = await sql('SELECT p.device_id, d.user_id AS owner FROM device_pairing_codes p LEFT JOIN devices d ON d.id = p.device_id WHERE p.code_hash = ?', codeHash);
    if (asked?.owner && !Object.keys(ACCOUNTS).some((account) => userId(account) === asked.owner)) {
      // Tells the waiting app, so it stops.
      await sql(`UPDATE device_pairing_codes SET failure = 'device_already_registered' WHERE code_hash = ? AND claimed_by_user_id IS NULL`, codeHash);
      throw new Error('That Mac belongs to a real account, so it was left alone.');
    }
    const [pairing] = await sql(
      `UPDATE device_pairing_codes SET claimed_by_user_id = ?
       WHERE code_hash = ? AND claimed_by_user_id IS NULL AND raw_token IS NULL AND failure IS NULL AND expires_at > ? RETURNING *`,
      user, codeHash, now,
    );
    if (!pairing) throw new Error('That code ran out or was used. Click Sign in in the app again for a new one.');
    try {
      const accounts = Object.keys(ACCOUNTS).map(userId);
      // Checked again as it writes: a real account may have taken this Mac since.
      const written = await sql(
        `INSERT INTO devices (id, user_id, name, platform, root_folder_path, last_seen_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (id) DO UPDATE SET user_id = excluded.user_id, name = excluded.name, platform = excluded.platform, root_folder_path = excluded.root_folder_path, last_seen_at = excluded.last_seen_at
         WHERE devices.user_id IN (${accounts.map(() => '?').join(', ')}) RETURNING id`,
        pairing.device_id, user, pairing.name, pairing.platform ?? 'macos', pairing.root_folder_path, now, now, ...accounts,
      );
      if (!written.length) throw new Error('That Mac belongs to a real account, so it was left alone.');
      await sql('UPDATE device_tokens SET revoked_at = ? WHERE device_id = ? AND revoked_at IS NULL', now, pairing.device_id);
      const token = `eavesy_device_${random()}`;
      await sql('INSERT INTO device_tokens (id, user_id, device_id, token_hash, name, created_at) VALUES (?, ?, ?, ?, ?, ?)', `dtok_test_${random().slice(0, 26)}`, user, pairing.device_id, await hash(token), pairing.name, now);
      // The waiting app collects it, once.
      await sql('UPDATE device_pairing_codes SET raw_token = ? WHERE code_hash = ?', token, codeHash);
    } catch (error) {
      // The same code can be tried again.
      await sql('UPDATE device_pairing_codes SET claimed_by_user_id = NULL WHERE code_hash = ? AND raw_token IS NULL', codeHash).catch((release) => {
        throw new Error(`${error.message} The code could not be freed either (${release.message}), so click Sign in in the app again for a new one.`, { cause: error });
      });
      throw error;
    }
    return { approved: pairing.name, account: user };
  }

  if (command === 'approve-computer') {
    // As answerLink does (web/src/server/computers.ts). The script makes and collects its own keys.
    const access = rest[2] ?? 'notes';
    const grants = { notes: ['["read","write"]', 'remember'], write: ['["read","write"]', 'recall'], read: ['["read"]', 'recall'] };
    if (!Object.hasOwn(grants, access)) throw new Error('Access is notes, write or read.');
    // By name for a computer whose link nobody can see, as in connect-test.yml. The name must be its own.
    const name = /^name=(.+)$/.exec(rest[0] ?? '')?.[1];
    const which = name ?? (await hash(plainCode(rest[0])));
    const user = await existing(rest[1] ?? 'solo');
    const [link] = await sql(
      `UPDATE computer_links SET user_id = ?, status = 'allowed', scopes_json = ?, agent_mode = ?
       WHERE ${name ? 'name' : 'code_hash'} = ? AND status = 'waiting' AND expires_at > ?
       AND (SELECT count(*) FROM computer_links other WHERE other.name = computer_links.name AND other.status = 'waiting' AND other.expires_at > ?) ${name ? '= 1' : '> 0'} RETURNING name`,
      user, ...grants[access], which, now, now,
    );
    if (!link) throw new Error(`That ${name ? 'name has no computer waiting, or more than one' : 'code ran out or was answered'}. Run the connect command again for a new one.`);
    return { approved: link.name, account: user, access };
  }

  if (command === 'list') {
    return {
      macs: await sql(`SELECT t.user_id AS account, t.name, t.last_used_at FROM device_tokens t WHERE t.user_id LIKE 'user\\_test\\_%' ESCAPE '\\' AND t.revoked_at IS NULL ORDER BY t.user_id, t.name`),
      agents: await sql(`SELECT t.user_id AS account, t.name, t.last_used_at FROM mcp_tokens t WHERE t.user_id LIKE 'user\\_test\\_%' ESCAPE '\\' AND t.revoked_at IS NULL AND (t.expires_at IS NULL OR t.expires_at > ?) ORDER BY t.user_id, t.name`, now),
    };
  }

  if (command === 'sign-out') {
    const user = userId(rest[0]);
    // Approved but not collected yet: the waiting app or script must not get in afterwards.
    await sql('UPDATE device_pairing_codes SET raw_token = NULL, expires_at = ? WHERE claimed_by_user_id = ? AND expires_at > ?', now, user, now);
    await sql(`UPDATE computer_links SET status = 'denied' WHERE user_id = ? AND status = 'allowed'`, user);
    const macs = await sql('UPDATE device_tokens SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL RETURNING id', now, user);
    const agents = await sql('UPDATE mcp_tokens SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL RETURNING id', now, user);
    return { account: user, macs: macs.length, agents: agents.length };
  }

  throw new Error('Commands: setup, approve-mac <code> [account], approve-computer <code | name=…> [account] [access], list, sign-out <account>.');
}

async function main() {
  const args = process.argv.slice(2);
  if (args[0] === '--print') {
    console.log(`async () => {\n${testAccounts}\nreturn testAccounts(cloudflare, accountId, ${JSON.stringify(args.slice(1))});\n}`);
    return;
  }
  const { CLOUDFLARE_API_TOKEN: token, CLOUDFLARE_ACCOUNT_ID: accountId } = process.env;
  if (!token || !accountId) throw new Error('Run it through scripts/cf with CLOUDFLARE_ACCOUNT_ID set, or use --print (docs/TESTING-ENVIRONMENTS.md).');
  const cloudflare = {
    async request({ method, path, query, body }) {
      const response = await fetch(`https://api.cloudflare.com/client/v4${path}${query ? `?${new URLSearchParams(query)}` : ''}`, {
        method,
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      const answer = await response.json().catch(() => null);
      if (!answer?.success) throw new Error(`Cloudflare said ${response.status}: ${(answer?.errors ?? []).map((error) => error.message).join('; ')}`);
      return answer;
    },
  };
  console.log(JSON.stringify(await testAccounts(cloudflare, accountId, args), null, 2));
}

if (typeof process !== 'undefined' && process.argv?.[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(error.message);
    process.exit(1);
  });
}
