import { appButton } from '@/components/ui/app-page';
import type { Invitation } from '@/lib/api/team';

/** One invitation with its two answers. */
export function InvitationRow({ invitation, busy, onAnswer }: { invitation: Invitation; busy: boolean; onAnswer: (accept: boolean) => void }) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-3">
      <div className="min-w-0">
        <p className="break-words text-sm text-ev-ink">
          Join <span className="font-round font-bold">{invitation.teamName}</span>
          {invitation.role === 'admin' ? ' as an admin' : ''}
        </p>
        {invitation.inviterEmail ? <p className="truncate text-[13px] text-ev-ink-2">Invited by {invitation.inviterEmail}. Your recordings stay private.</p> : null}
      </div>
      <span className="flex shrink-0 gap-2">
        <button type="button" disabled={busy} onClick={() => onAnswer(false)} className={appButton('ghost', 'sm')}>Decline</button>
        <button type="button" disabled={busy} onClick={() => onAnswer(true)} className={appButton('primary', 'sm')}>Join</button>
      </span>
    </div>
  );
}
