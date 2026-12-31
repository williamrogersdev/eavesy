import { Check, Copy } from 'lucide-react';
import { type FormEvent, useState } from 'react';
import { z } from 'zod';
import { AppAlert, AppSection, appButton, appInput } from '@/components/ui/app-page';
import { callTeam, type Change, type InTeam, type Role, roleSchema } from '@/lib/api/team';
import { teamInvitePath } from '@/lib/team-invite';

const ROLE: Record<Role, string> = { owner: 'Owner', admin: 'Admin', member: 'Member' };
type EmailOutcome = 'sent' | 'failed' | 'unknown' | 'off';
const inviteResultSchema = z.object({ id: z.string(), email: z.enum(['sent', 'failed', 'unknown', 'off']) });

/** Everyone in the team and everyone invited, with the form that adds more. */
export function TeamPeople({ state, busy, change }: { state: InTeam; busy: boolean; change: Change }) {
  const { team, me, members, invites, emailsInvites } = state;
  const manages = team.role !== 'member';
  const [email, setEmail] = useState('');
  const [role, setRole] = useState<'member' | 'admin'>('member');
  const [sent, setSent] = useState<{ to: string; id: string | null; email: EmailOutcome } | null>(null);

  const invite = (event: FormEvent) => {
    event.preventDefault();
    const to = email.trim();
    setSent(null);
    void change(async () => {
      const result = inviteResultSchema.safeParse(await callTeam('POST', '/api/team/invites', { email: to, role }));
      setSent({ to, id: result.success ? result.data.id : null, email: result.success ? result.data.email : 'unknown' });
    }).then((done) => {
      if (done) setEmail('');
    });
  };
  /** Whether the caller may change or remove this member: owners anyone, admins only members. */
  const manageable = (target: Role) => team.role === 'owner' || (team.role === 'admin' && target === 'member');

  return (
    <AppSection title="People">
      {manages ? (
        <>
          <form onSubmit={invite} className="flex flex-col gap-2 sm:flex-row">
            <input
              type="email"
              required
              aria-label="Email address to invite"
              value={email}
              onChange={(event) => setEmail(event.target.value)}
              placeholder="Invite by email"
              autoComplete="off"
              className={appInput}
            />
            {team.role === 'owner' ? (
              <select aria-label="Role" value={role} onChange={(event) => setRole(event.target.value === 'admin' ? 'admin' : 'member')} className={`${appInput} sm:w-32`}>
                <option value="member">Member</option>
                <option value="admin">Admin</option>
              </select>
            ) : null}
            <button type="submit" disabled={busy || !email.trim()} className={appButton('primary')}>Invite</button>
          </form>
          {sent ? (
            <AppAlert tone={sent.email === 'sent' ? 'success' : 'info'}>
              <div className="flex flex-wrap items-center justify-between gap-3">
                <p className="min-w-0 flex-1 basis-64 break-words">
                  {sent.id ? inviteNotice(sent.to, sent.email) : `${sent.to} is invited. Copy their link from the list below.`}
                </p>
                {sent.id && sent.email !== 'sent' ? <CopyLink id={sent.id} to={sent.to} /> : null}
              </div>
            </AppAlert>
          ) : !emailsInvites ? (
            <p className="text-[13px] text-ev-ink-2">Eavesy can’t send email yet. You’ll get a link to pass on.</p>
          ) : null}
        </>
      ) : null}
      <ul className="divide-y divide-ev-line rounded-[var(--ev-r-panel)] bg-ev-raised shadow-[0_0_0_0.5px_var(--ev-line-strong)]">
        {members.map((member) => (
          <li key={member.userId} className="flex items-center justify-between gap-3 px-4 py-2.5">
            <div className="min-w-0">
              <p className="truncate font-round text-sm font-bold text-ev-ink">
                {member.name || member.email || 'Someone'}
                {member.userId === me ? <span className="ml-1.5 font-sans text-xs font-normal text-ev-ink-2">you</span> : null}
              </p>
              {member.name && member.email ? <p className="truncate text-[13px] text-ev-ink-2">{member.email}</p> : null}
            </div>
            <span className="flex shrink-0 items-center gap-2">
              {team.role === 'owner' && member.userId !== me ? (
                <select
                  aria-label={`Role of ${member.name || member.email || 'this person'}`}
                  value={member.role}
                  disabled={busy}
                  onChange={(event) => {
                    const next = roleSchema.safeParse(event.target.value);
                    if (next.success) void change(() => callTeam('PATCH', '/api/team/members', { userId: member.userId, role: next.data }));
                  }}
                  className={`${appInput} h-8 w-28`}
                >
                  {roleSchema.options.map((option) => <option key={option} value={option}>{ROLE[option]}</option>)}
                </select>
              ) : (
                <span className="text-[13px] text-ev-ink-2">{ROLE[member.role]}</span>
              )}
              {member.userId !== me && manageable(member.role) ? (
                <button type="button" disabled={busy} onClick={() => void change(() => callTeam('DELETE', '/api/team/members', { userId: member.userId }))} className={appButton('ghost', 'sm')}>
                  Remove
                </button>
              ) : null}
            </span>
          </li>
        ))}
        {invites.map((pending) => (
          <li key={pending.id} className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2 px-4 py-2.5">
            <div className="min-w-0">
              <p className="truncate text-sm text-ev-ink">{pending.email}</p>
              <p className="text-[13px] text-ev-ink-2">Invited{pending.role === 'admin' ? ' as admin' : ''}, hasn’t joined yet</p>
            </div>
            <span className="flex shrink-0 items-center gap-2">
              <CopyLink id={pending.id} to={pending.email} />
              <button
                type="button"
                disabled={busy}
                aria-label={`Cancel the invitation for ${pending.email}`}
                onClick={() => {
                  setSent(null);
                  void change(() => callTeam('DELETE', '/api/team/invites', { id: pending.id }));
                }}
                className={appButton('ghost', 'sm')}
              >
                Cancel
              </button>
            </span>
          </li>
        ))}
      </ul>
    </AppSection>
  );
}

function inviteNotice(to: string, email: EmailOutcome): string {
  if (email === 'sent') return `Emailed ${to}.`;
  if (email === 'unknown') return `${to} is invited, but the email may not have gone out. Send them the link to be sure.`;
  return `${to} is invited, but no email went out. Send them the link.`;
}

function CopyLink({ id, to }: { id: string; to: string }) {
  const [state, setState] = useState<'idle' | 'copied' | 'failed'>('idle');
  const link = () => `${window.location.origin}${teamInvitePath(id)}`;
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(link());
      setState('copied');
    } catch {
      setState('failed');
    }
  };
  // Where the browser has no clipboard or refuses it, the link itself can still be selected.
  if (state === 'failed') {
    return <input readOnly aria-label={`Invitation link for ${to}`} value={link()} onFocus={(event) => event.target.select()} className={`${appInput} h-8 w-56`} />;
  }
  return (
    <button
      type="button"
      aria-label={state === 'copied' ? `Copied the link for ${to}` : `Copy the link for ${to}`}
      onClick={() => void copy()}
      className={appButton('secondary', 'sm')}
    >
      {state === 'copied' ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
      {state === 'copied' ? 'Copied' : 'Copy link'}
    </button>
  );
}
