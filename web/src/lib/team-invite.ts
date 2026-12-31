/** Where an invitation opens. The id only says which one: accepting it takes an account with the invited address. */
export function teamInvitePath(id: string): string {
  return `/app/team?invite=${encodeURIComponent(id)}`;
}
