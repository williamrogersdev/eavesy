import { expect, test } from 'bun:test';
import { ticketChoices } from './tickets';

const ticket = (id: string, title: string, project: string | null = null) => ({ id, title, project }) as Parameters<typeof ticketChoices>[0][number];
const open = [ticket('a', 'Fix the invoice export', 'Repackify'), ticket('b', 'Invite emails bounce')];

test('typing narrows the open tickets and always offers a new one', () => {
  expect(ticketChoices(open, '').map((choice) => choice.kind)).toEqual(['open', 'open']);
  expect(ticketChoices(open, ' repackify  invoice ')).toEqual([{ kind: 'open', ticket: open[0] }, { kind: 'new', title: 'repackify invoice' }]);
  expect(ticketChoices(open, 'dark mode')).toEqual([{ kind: 'new', title: 'dark mode' }]);
});
