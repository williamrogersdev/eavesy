import { invoke } from './marking';

/**
 * Gives the keyboard back to the app you were in. Does nothing if the card never took it.
 * `untouched` is an item whose reply you clicked into and left as it was.
 */
export const giveKeysBack = (untouched: number | null = null) => void invoke('agents_edit_done', { untouched });

/** You went to another window or app. The field stays focused, and the keyboard isn't moved. */
export const leftWindow = (untouched: number | null) => void invoke('agents_left', { untouched });

/** You came back to a reply you'd left as it was, and are changing it. */
export const startedTyping = (id: number) => void invoke('agents_typing', { id });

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
