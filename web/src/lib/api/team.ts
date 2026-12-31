import { z } from 'zod';

export const roleSchema = z.enum(['owner', 'admin', 'member']);
export type Role = z.infer<typeof roleSchema>;

const invitationSchema = z.object({ id: z.string(), teamName: z.string(), role: z.enum(['admin', 'member']), inviterEmail: z.string().nullable().optional() });
/** An invitation waiting for the signed-in person. */
export type Invitation = z.infer<typeof invitationSchema>;

const waiting = {
  /** The address invitations are matched against, so someone can tell an inviter which one to use. */
  email: z.string().nullable().optional(),
  invitations: z.array(invitationSchema).default([]),
};

export const waitingSchema = z.object({ invitations: waiting.invitations });

export const teamSchema = z.union([
  z.object({ team: z.null(), ...waiting }),
  z.object({
    team: z.object({
      id: z.string(),
      name: z.string(),
      role: roleSchema,
      about: z.string().nullable().optional(),
      vocabulary: z.array(z.string()).optional(),
      sharesRecordings: z.boolean().default(false),
    }),
    ...waiting,
    me: z.string(),
    members: z.array(z.object({ userId: z.string(), name: z.string().nullable(), email: z.string().nullable(), role: roleSchema })),
    invites: z.array(z.object({ id: z.string(), email: z.string(), role: z.enum(['admin', 'member']) })),
    emailsInvites: z.boolean().default(false),
  }),
]);
export type TeamState = z.infer<typeof teamSchema>;
export type InTeam = Extract<TeamState, { me: string }>;

/** Runs one change to the team, then reloads it; false when it failed. */
export type Change = (run: () => Promise<unknown>) => Promise<boolean>;

const failureSchema = z.object({ error: z.string().optional(), message: z.string().optional() });

/** Calls the team API; throws the server's own sentence when it sends one. */
export async function callTeam(method: string, path: string, body?: unknown): Promise<unknown> {
  const response = await fetch(path, {
    method,
    headers: body === undefined ? undefined : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (response.ok) return await response.json().catch(() => null);
  const failure = failureSchema.safeParse(await response.json().catch(() => null));
  // Rate limits send their sentence as `error`; other failures send a code there and the sentence as `message`.
  const sentence = failure.success ? failure.data.message ?? (response.status === 429 ? failure.data.error : undefined) : undefined;
  throw new Error(sentence || 'That didn’t work. Try again.');
}

export function answerInvitation(id: string, accept: boolean): Promise<unknown> {
  return callTeam('POST', '/api/team/invites/answer', { id, accept });
}
