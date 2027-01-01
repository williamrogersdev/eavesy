import { useState } from 'react';
import { InvitationRow } from '@/components/team/invitation-row';
import { createResource } from '@/lib/api/shared-resource';
import { answerInvitation, waitingSchema } from '@/lib/api/team';
import { useRouter } from '@/lib/next-compat/navigation';

const waiting = createResource('/api/team?waiting=1', (json) => waitingSchema.parse(json).invitations);

export function refreshWaitingInvites() {
  return waiting.refresh();
}

/** Invitations for the signed-in address, above whatever page is open: an invited person may never get an email. */
export function WaitingInvites() {
  const { data } = waiting.use();
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (!data?.length) return null;

  async function answer(id: string, accept: boolean) {
    setBusy(true);
    setError(null);
    try {
      await answerInvitation(id, accept);
      if (accept) await router.push('/app/team');
      await waiting.refresh();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'That didn’t work. Try again.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <section aria-label="Team invitations" className="border-b border-ev-line bg-ev-manila-soft px-4 py-3 sm:px-6 lg:px-8">
      <ul className="flex flex-col gap-3">
        {data.map((invitation) => (
          <li key={invitation.id}>
            <InvitationRow invitation={invitation} busy={busy} onAnswer={(accept) => void answer(invitation.id, accept)} />
          </li>
        ))}
      </ul>
      {error ? <p role="alert" className="mt-2 text-[13px] text-ev-warn-ink">{error}</p> : null}
    </section>
  );
}
