import { expect, test } from 'bun:test';
import { answerLibrary } from './library-answer';
const source = { id: 's', meetingId: 'm', title: 'Synthetic', startMs: 0, endMs: 1000, text: 'We agreed to launch Friday.' };
for (const shape of ['object', 'string', 'choices']) {
  test(`accepts Workers AI structured ${shape} responses without weakening citations`, async () => {
    const reply = { claims: [{ text: 'Launch is Friday.', kind: 'decision', sourceIds: ['s'] }], unanswered: [] };
    const ai = { run: async () => shape === 'choices' ? { choices: [{ message: { content: JSON.stringify(reply) } }] } : { response: shape === 'object' ? reply : JSON.stringify(reply) } };
    expect((await answerLibrary(ai, 'When is launch?', [source])).claims[0].citations[0].id).toBe('s');
  });
}
test('a draft cut off at the token limit is dropped, and the audit still answers', async () => {
  const reply = { claims: [{ text: 'Launch is Friday.', kind: 'decision', sourceIds: ['s'] }], unanswered: [] };
  const inputs: string[] = [];
  let call = 0;
  const ai = { run: async (_model: string, input: unknown) => {
    inputs.push(JSON.stringify(input));
    return call++ === 0 ? { choices: [{ finish_reason: 'length', message: { content: JSON.stringify(reply) } }] } : { response: reply };
  } };
  expect((await answerLibrary(ai, 'When is launch?', [source])).claims[0].citations[0].id).toBe('s');
  expect(inputs[1]).toContain('No valid draft exists');
});
test('the draft is asked not to reason; the audit model is not sent that switch', async () => {
  const reply = { claims: [{ text: 'Launch is Friday.', kind: 'decision', sourceIds: ['s'] }], unanswered: [] };
  const inputs: Record<string, unknown>[] = [];
  const ai = { run: async (_model: string, input: unknown) => { inputs.push(input as Record<string, unknown>); return { response: reply }; } };
  await answerLibrary(ai, 'When is launch?', [source]);
  expect(inputs[0]).toMatchObject({ chat_template_kwargs: { enable_thinking: false }, max_tokens: 8192 });
  expect(inputs[1]).not.toHaveProperty('chat_template_kwargs');
  expect(inputs[1]).toMatchObject({ max_tokens: 8192 });
});
