import { createFileRoute } from '@tanstack/react-router';
import { Bot, CalendarDays } from 'lucide-react';
import { type FormEvent, useCallback, useEffect, useId, useState } from 'react';
import { z } from 'zod';
import { Link } from '@/components/ui/app-link';
import { SettingsTabs } from '@/components/settings/settings-tabs';
import { AppAlert, AppEmptyState, AppPage, AppPageHeader, AppSection, appButton } from '@/components/ui/app-page';
import { getMeetingCapture, getUpcomingMeetings, setCaptureMode, type UpcomingMeeting } from '@/lib/api/calendar';
import { notetakerToggle, wantsNotetaker, type CaptureDefault } from '@/lib/meetings/capture-plan';

export const Route = createFileRoute('/app/notetaker')({ component: NotetakerPage });

const botSchema = z.object({
  id: z.string(),
  meetingId: z.string().nullable(),
  meetingUrl: z.string(),
  platform: z.enum(['zoom', 'meet', 'teams']),
  title: z.string().nullable(),
  joinAt: z.number().nullable(),
  status: z.string(),
  statusDetail: z.string().nullable(),
  createdAt: z.number(),
});
const listSchema = z.object({ available: z.boolean(), bots: z.array(botSchema) });
const errorSchema = z.object({ error: z.string().optional(), warning: z.string().optional() });
type MeetingBot = z.infer<typeof botSchema>;

const PLATFORM: Record<MeetingBot['platform'], string> = { zoom: 'Zoom', meet: 'Google Meet', teams: 'Teams' };
const STATUS: Record<string, string> = {
  scheduling: 'Sending…',
  scheduled: 'Scheduled',
  joining: 'Joining',
  waiting_room: 'In the waiting room',
  in_call: 'In the meeting, not recording yet',
  recording: 'Recording',
  call_ended: 'Call ended',
  collecting: 'Writing up',
  done: 'Done',
  failed: 'Did not record',
  cancelled: 'Cancelled',
};
const FAILURE: Record<string, string> = {
  bot_kicked_from_waiting_room: 'It was not admitted from the waiting room.',
  timeout_exceeded_waiting_room: 'Nobody admitted it from the waiting room.',
  timeout_exceeded_noone_joined: 'Nobody joined the meeting.',
  meeting_not_found: 'The link did not lead to a meeting.',
  sign_in_required: 'The meeting only admits signed-in accounts.',
  join_failed: 'It could not find its way into the meeting.',
  bot_removed: 'It was removed from the meeting.',
  bot_error: 'It stopped with an error.',
  bot_never_reported: 'It did not start.',
  start_failed: 'It could not be started. Try again.',
  lost_track: 'It stopped reporting before the meeting finished.',
  provider_unavailable: 'The notetaker service was unavailable.',
  provider_retired: 'It was sent through a service Eavesy no longer uses.',
};
const ACTIVE = new Set(['scheduling', 'scheduled', 'joining', 'waiting_room', 'recording', 'call_ended', 'collecting']);
const IN_CALL = new Set(['joining', 'waiting_room', 'recording']);

const LOAD_ERROR = 'Could not load your notetakers. Refresh to retry.';

/** The server's `{ error, warning }` body, or nothing when it isn't one. */
async function messageOf(response: Response) {
  const parsed = errorSchema.safeParse(await response.json().catch(() => ({})));
  return parsed.success ? parsed.data : {};
}

const field = 'h-10 w-full rounded-[var(--ev-r-ctl)] border border-ev-line bg-ev-paper px-3 text-sm text-ev-ink outline-none transition-colors placeholder:text-ev-ink-3 focus:border-ev-coat';
const label = 'font-round text-[13px] font-bold text-ev-ink';

function when(bot: MeetingBot) {
  const at = new Date(bot.joinAt ?? bot.createdAt);
  return at.toLocaleString(undefined, { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
}

function NotetakerPage() {
  const ids = useId();
  const [available, setAvailable] = useState<boolean | null>(null);
  const [bots, setBots] = useState<MeetingBot[]>([]);
  const [meetingUrl, setMeetingUrl] = useState('');
  const [title, setTitle] = useState('');
  const [startAt, setStartAt] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  const load = useCallback(async () => {
    try {
      const response = await fetch('/api/meeting-bots/');
      if (!response.ok) throw new Error('load failed');
      const data = listSchema.parse(await response.json());
      setAvailable(data.available);
      setBots(data.bots);
      setError((current) => (current === LOAD_ERROR ? '' : current));
    } catch {
      setError(LOAD_ERROR);
    }
  }, []);

  // Null until loaded; `false` when no calendar is connected; 'error' when it couldn't be read.
  const [upcoming, setUpcoming] = useState<UpcomingMeeting[] | false | 'error' | null>(null);
  const [captureDefault, setCaptureDefault] = useState<CaptureDefault>('mac');
  const [changing, setChanging] = useState<string | null>(null);

  const loadUpcoming = useCallback(async () => {
    try {
      const [meetings, prefs] = await Promise.all([getUpcomingMeetings(), getMeetingCapture()]);
      setUpcoming(meetings ?? false);
      setCaptureDefault(prefs.captureDefault);
    } catch {
      // The link form below still works without the calendar.
      setUpcoming('error');
    }
  }, []);
  useEffect(() => {
    void loadUpcoming();
  }, [loadUpcoming]);

  /** Sends the Notetaker to one calendar meeting, or takes it back off. */
  async function toggle(meeting: UpcomingMeeting) {
    setChanging(meeting.id);
    setError('');
    try {
      await setCaptureMode(meeting.id, notetakerToggle(meeting.mode, captureDefault));
      await loadUpcoming();
    } catch {
      setError('Could not change that meeting. Please retry.');
    } finally {
      setChanging(null);
    }
  }

  const anyActive = bots.some((bot) => ACTIVE.has(bot.status));
  useEffect(() => {
    void load();
  }, [load]);
  useEffect(() => {
    if (!anyActive) return;
    const timer = setInterval(() => void load(), 10_000);
    return () => clearInterval(timer);
  }, [anyActive, load]);

  async function send(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const joinAt = startAt ? new Date(startAt).getTime() : null;
      const response = await fetch('/api/meeting-bots/', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ meetingUrl, title: title || null, joinAt }),
      });
      const body = await messageOf(response);
      if (!response.ok) {
        setError(body.error ?? 'The notetaker could not be sent. Please retry.');
        return;
      }
      setNotice(body.warning ?? (joinAt ? 'Scheduled. It joins at the start time.' : 'On its way. Admit “Eavesy Notetaker” if the meeting has a waiting room.'));
      setMeetingUrl('');
      setTitle('');
      setStartAt('');
      await load();
    } catch {
      setError('The notetaker could not be sent. Check your connection and retry.');
    } finally {
      setBusy(false);
    }
  }

  async function stop(bot: MeetingBot) {
    setError('');
    try {
      const response = await fetch(`/api/meeting-bots/${bot.id}`, { method: 'DELETE' });
      if (!response.ok) setError((await messageOf(response)).error ?? 'Could not stop the notetaker.');
    } catch {
      setError('Could not stop the notetaker. Check your connection and retry.');
    } finally {
      await load();
    }
  }

  return (
    <AppPage width="reading">
      <SettingsTabs />
      <AppPageHeader
        title="Notetaker"
        description="A bot that joins a Google Meet or Teams call for you and takes the notes."
      />
      {error ? <AppAlert>{error}</AppAlert> : null}
      {notice ? <AppAlert tone="success">{notice}</AppAlert> : null}

      {available === false ? (
        <AppEmptyState
          icon={<Bot />}
          title="Notetaker isn't set up here"
          description="This Eavesy server doesn't run the meeting bot. Record calls with the Mac app instead."
        />
      ) : (
        <>
        <AppSection title="Your next meetings">
          {upcoming === null ? (
            <p role="status" className="text-sm text-ev-ink-2">Loading your calendar…</p>
          ) : upcoming === 'error' ? (
            <div className="flex items-center justify-between gap-3 rounded-[var(--ev-r-panel)] bg-ev-warn-soft px-4 py-3">
              <p role="alert" className="text-sm text-ev-warn-ink">Could not load your calendar.</p>
              <button type="button" onClick={() => { setUpcoming(null); void loadUpcoming(); }} className={appButton('secondary', 'sm')}>Try again</button>
            </div>
          ) : upcoming === false ? (
            <div className="flex items-center justify-between gap-3 rounded-[var(--ev-r-panel)] bg-ev-well px-4 py-3">
              <p className="flex min-w-0 items-center gap-2.5 text-sm text-ev-ink-2">
                <CalendarDays className="h-4 w-4 shrink-0" strokeWidth={1.75} />
                Connect your calendar to send the notetaker with one click.
              </p>
              <Link href="/app/integrations" className={appButton('primary', 'sm')}>Connect</Link>
            </div>
          ) : upcoming.length === 0 ? (
            <p className="text-sm text-ev-ink-2">Nothing on your calendar in the next day.</p>
          ) : (
            <ul className="flex flex-col gap-2">
              {upcoming.map((meeting) => {
                const going = wantsNotetaker(meeting.mode);
                return (
                  <li key={meeting.id} className="flex items-center justify-between gap-3 rounded-[var(--ev-r-panel)] bg-ev-well px-4 py-3">
                    <div className="min-w-0">
                      <p className="truncate font-round text-sm font-bold text-ev-ink">{meeting.title}</p>
                      <p className="text-[13px] text-ev-ink-2">
                        {new Date(meeting.startsAt).toLocaleString(undefined, { weekday: 'short', hour: 'numeric', minute: '2-digit' })}
                        {meeting.notetakerCanJoin ? (going ? ' · Notetaker will join' : '') : ' · Not a Meet or Teams call'}
                      </p>
                    </div>
                    {meeting.notetakerCanJoin ? (
                      <button
                        type="button"
                        disabled={changing === meeting.id}
                        aria-pressed={going}
                        onClick={() => void toggle(meeting)}
                        className={appButton(going ? 'ghost' : 'secondary', 'sm')}
                      >
                        {going ? 'Don’t send' : 'Send notetaker'}
                      </button>
                    ) : null}
                  </li>
                );
              })}
            </ul>
          )}
        </AppSection>

        <AppSection title="Or paste a meeting link">
        <form onSubmit={(event) => void send(event)} className="flex flex-col gap-3">
          <label className="flex flex-col gap-1.5" htmlFor={`${ids}-url`}>
            <span className={label}>Meeting link</span>
            <input
              id={`${ids}-url`}
              type="url"
              required
              value={meetingUrl}
              onChange={(event) => setMeetingUrl(event.target.value)}
              placeholder="https://meet.google.com/abc-defg-hij  or a Teams link"
              autoComplete="off"
              className={field}
            />
          </label>
          <div className="grid gap-3 sm:grid-cols-2">
            <label className="flex flex-col gap-1.5" htmlFor={`${ids}-title`}>
              <span className={label}>
                Title <span className="font-sans text-[12px] font-normal text-ev-ink-2">optional</span>
              </span>
              <input
                id={`${ids}-title`}
                value={title}
                maxLength={200}
                onChange={(event) => setTitle(event.target.value)}
                placeholder="Weekly sync"
                className={field}
              />
            </label>
            <label className="flex flex-col gap-1.5" htmlFor={`${ids}-at`}>
              <span className={label}>
                Start time <span className="font-sans text-[12px] font-normal text-ev-ink-2">empty joins now</span>
              </span>
              <input
                id={`${ids}-at`}
                type="datetime-local"
                value={startAt}
                onChange={(event) => setStartAt(event.target.value)}
                className={field}
              />
            </label>
          </div>
          <p className="text-[13px] text-ev-ink-2">
            Everyone in the call sees the notetaker join. Let them know it records.
          </p>
          <div>
            <button type="submit" disabled={busy || available === null} className={appButton('primary')}>
              <Bot className="h-4 w-4" strokeWidth={2} />
              {busy ? 'Sending…' : startAt ? 'Schedule notetaker' : 'Send notetaker now'}
            </button>
          </div>
        </form>
        </AppSection>
        </>
      )}

      {bots.length > 0 ? (
        <AppSection title="Sent">
          <ul className="flex flex-col gap-2">
            {bots.map((bot) => (
              <li key={bot.id} className="flex flex-col gap-1 rounded-[var(--ev-r-panel)] bg-ev-well px-4 py-3 sm:flex-row sm:items-center sm:justify-between">
                <div className="min-w-0">
                  <p className="truncate font-round text-sm font-bold text-ev-ink">
                    {bot.title || `${PLATFORM[bot.platform]} meeting`}
                  </p>
                  <p className="text-[13px] text-ev-ink-2">
                    {when(bot)} · {STATUS[bot.status] ?? bot.status}
                    {bot.status === 'failed' && bot.statusDetail && FAILURE[bot.statusDetail] ? ` · ${FAILURE[bot.statusDetail]}` : ''}
                  </p>
                </div>
                <div className="flex shrink-0 gap-2">
                  {bot.meetingId ? (
                    <Link href={`/app/meetings/${bot.meetingId}`} className={appButton('secondary', 'sm')}>Open</Link>
                  ) : null}
                  {bot.status === 'scheduled' || bot.status === 'scheduling' ? (
                    <button type="button" onClick={() => void stop(bot)} className={appButton('ghost', 'sm')}>Cancel</button>
                  ) : IN_CALL.has(bot.status) ? (
                    <button type="button" onClick={() => void stop(bot)} className={appButton('ghost', 'sm')}>Make it leave</button>
                  ) : null}
                </div>
              </li>
            ))}
          </ul>
        </AppSection>
      ) : null}
    </AppPage>
  );
}
