import { invoke } from './marking';

/**
 * Gives the keyboard back to the app you were in. Does nothing if the card never took it.
 * `untouched` is an item whose reply you clicked into and left as it was.
 */
export const giveKeysBack = (untouched: number | null = null) => void invoke('agents_edit_done', { untouched });

/** Whether you're in the middle of a reply to this item. Doesn't move the keyboard. */
export const setTyping = (id: number, typing: boolean) => void invoke('agents_typing', { id, typing });

/**
 * Props for a text field on the reply card. The card never takes the keyboard by
 * itself, so a field asks for it when you click in and gives it back when you
 * leave. WebKit sends no focus event while the card is without the keyboard,
 * which is why the press asks for it too.
 */
export function cardField(id: number, untouched = false) {
  const edit = () => void invoke('agents_edit', { id });
  return { onPointerDown: edit, onFocus: edit, onBlur: () => giveKeysBack(untouched ? id : null) };
}
