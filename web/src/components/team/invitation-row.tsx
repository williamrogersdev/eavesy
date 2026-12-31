import { appButton } from '@/components/ui/app-page';
import type { Invitation } from '@/lib/api/team';

/** One invitation with its two answers. Someone already in a team can't join another, so they can only decline. */
export function InvitationRow({ invitation, busy, inTeam = false, onAnswer }: { invitation: Invitation; busy: boolean; inTeam?: boolean; onAnswer: (accept: boolean) => void }) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-3">
      <div className="min-w-0">
        <p className="break-words text-sm text-ev-ink">
          Join <span className="font-round font-bold">{invitation.teamName}</span>
          {invitation.role === 'admin' ? ' as an admin' : ''}
        </p>
        <p className="break-words text-[13px] text-ev-ink-2">
          {invitation.inviterEmail ? `Invited by ${invitation.inviterEmail}. ` : ''}
          {inTeam ? 'Leave your team first to join.' : 'Joining shares none of your recordings, notes or projects.'}
        </p>
      </div>
      <span className="flex shrink-0 gap-2">
        <button type="button" disabled={busy} onClick={() => onAnswer(false)} className={appButton('ghost', 'sm')}>Decline</button>
        {inTeam ? null : <button type="button" disabled={busy} onClick={() => onAnswer(true)} className={appButton('primary', 'sm')}>Join</button>}
      </span>
    </div>
  );
}
