import { useLocation } from '@tanstack/react-router';
import { InvitationRow } from '@/components/team/invitation-row';
import { AppAlert, AppSection, appButton } from '@/components/ui/app-page';
import { answerInvitation, type Change, type TeamState } from '@/lib/api/team';
import { teamInvitePath } from '@/lib/team-invite';
import { useSignOut } from '@/lib/use-sign-out';

/** The invitations waiting for this account, and what to do when an opened link isn't one of them. */
export function Invitations({ state, busy, change }: { state: TeamState; busy: boolean; change: Change }) {
  const opened = useLocation({ select: (location) => (location.search as { invite?: unknown }).invite });
  const signOut = useSignOut();
  const { invitations } = state;
  const link = typeof opened === 'string' && opened ? opened : null;
  const sentByUs = link && state.team ? state.invites.find((invite) => invite.id === link) : undefined;
  const unmatched = link && !invitations.some((invitation) => invitation.id === link);

  return (
    <>
      {sentByUs ? (
        <AppAlert tone="info">This link is for {sentByUs.email}. Send it to them; they open it signed in with that address.</AppAlert>
      ) : unmatched && !state.team ? (
        <AppAlert tone="info">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <p className="min-w-0 flex-1 basis-64">
              This invitation isn’t open for {state.email ?? 'this account'}. It’s for another address, or it was already used or canceled.
            </p>
            <button
              type="button"
              className={appButton('secondary', 'sm')}
              onClick={() => void signOut({ redirectUrl: `/sign-in?redirect_url=${encodeURIComponent(teamInvitePath(link))}` }).catch(() => window.location.assign('/sign-in'))}
            >
              Use another account
            </button>
          </div>
        </AppAlert>
      ) : null}
      {invitations.length > 0 ? (
        <AppSection title="Invitations" className="max-w-2xl">
          <ul className="flex flex-col gap-2">
            {invitations.map((invitation) => (
              <li key={invitation.id} className="rounded-[var(--ev-r-panel)] bg-ev-well px-4 py-3">
                <InvitationRow invitation={invitation} busy={busy} inTeam={state.team !== null} onAnswer={(accept) => void change(() => answerInvitation(invitation.id, accept))} />
              </li>
            ))}
          </ul>
        </AppSection>
      ) : null}
    </>
  );
}
