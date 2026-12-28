import { createGenerationRequest } from './generation.js';
import { isUrlOnlyText } from './exclusions.js';

// Small passages keep the prompt and answer inside common local context windows.
export const PASSAGE_LENGTH = 2_000;
const LABEL = /^(?:here(?:'s| is)\s+(?:the\s+)?(?:revised|corrected|improved|rewritten|edited)\s+(?:text|version|statement)(?:\s+is)?|(?:revised|corrected|improved|rewritten|edited)\s+(?:text|version|statement))\s*:\s*/i;

// Remove wrappers the model added, never ones that were already in the source.
export function cleanSuggestion(value, source = '', keepEdges = true) {
  const original = String(source ?? '');
  const body = original.trim();
  let text = String(value ?? '').trim();
  if (!body.includes('```')) text = text.replace(/^```(?:text|markdown)?\s*/i, '').replace(/\s*```$/, '').trim();
  if (!LABEL.test(body)) text = text.replace(LABEL, '');
  if (!/^["“]/.test(body)) text = text.replace(/^"([^"]*)"$/, '$1');
  text = text.trim();
  if (!text || !keepEdges || !body) return text;
  // Selections often include indentation or a final line break.
  return original.match(/^\s*/)[0] + text + original.match(/\s*$/)[0];
}

// Joining the passages always reproduces the source exactly.
export function splitPassages(text, limit = PASSAGE_LENGTH) {
  const passages = [];
  let rest = text;
  while (rest.length > limit) {
    const window = rest.slice(0, limit);
    let cut = 0;
    for (const boundary of [/\n[^\S\n]*\n\s*/g, /\n\s*/g, /[.!?。！？]["'”’)]*\s+/g, /\s+/g]) {
      for (const match of window.matchAll(boundary)) cut = match.index + match[0].length;
      if (cut >= limit / 3) break;
    }
    if (!cut) cut = /[\uD800-\uDBFF]/.test(window.at(-1)) ? limit - 1 : limit;
    passages.push(rest.slice(0, cut));
    rest = rest.slice(cut);
  }
  if (rest) passages.push(rest);
  return passages;
}

// `send` makes one model request and resolves to its complete raw answer.
export async function generateText(config, { action, text, tone, customInstruction, translationTarget, writingGoals }, send, onChunk = () => {}) {
  const build = source => createGenerationRequest(config, action, source, tone, customInstruction, translationTarget, writingGoals);
  const request = build(text);
  if (action.startsWith('reply')) {
    const reply = cleanSuggestion(await send(request, onChunk), request.source, false);
    if (!reply) throw new Error('Ollama returned an empty suggestion.');
    return { request, suggestion: reply };
  }
  let suggestion = '';
  for (const passage of splitPassages(request.source)) {
    if (!passage.trim() || isUrlOnlyText(passage)) {
      suggestion += passage;
      onChunk(passage);
      continue;
    }
    const answer = cleanSuggestion(await send(build(passage), onChunk), passage);
    if (!answer) throw new Error('Ollama returned an empty suggestion.');
    suggestion += answer;
    onChunk(passage.match(/\s*$/)[0]);
  }
  return { request, suggestion };
}
