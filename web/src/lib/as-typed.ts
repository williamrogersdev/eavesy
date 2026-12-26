/**
 * For a field whose words are looked up or kept exactly as typed: searches, names, model ids.
 * Without it macOS offers a correction there, and that takes the next arrow and Return for itself.
 */
export const AS_TYPED = { autoCorrect: 'off', autoCapitalize: 'off', spellCheck: false } as const;
