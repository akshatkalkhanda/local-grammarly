import { isUrlOnlyText } from './exclusions.js';

const words = new Intl.Segmenter('en', { granularity: 'word' });

const SECRET = [
  /\b(?:password|passwd|passphrase|pwd|secret|(?:access|auth|bearer)[ _-]?token|api[ _-]?key|private[ _-]?key|client[ _-]?secret)\s*[:=]\s*\S/i,
  /-----BEGIN [A-Z ]+-----/,
  /\b(?:AKIA[0-9A-Z]{16}|gh[pousr]_[A-Za-z0-9]{20,}|xox[abprs]-[A-Za-z0-9-]{10,}|eyJ[\w-]{10,}\.[\w-]{10,})/
];
// Names that rarely begin an ordinary sentence in lower case.
const COMMAND = /^(?:[$%#>]\s+)?(?:sudo\s+)?(?:kubectl|docker|podman|git|npm|npx|yarn|pnpm|pip3?|brew|ssh|scp|rsync|curl|wget|systemctl|journalctl|helm|terraform|ansible(?:-playbook)?|aws|chmod|chown|grep|sed|awk|psql|dnf|yum|apt(?:-get)?)\s+\S/;
const FLAG_OR_PIPE = /^(?:[$%#>]\s+)?[a-z][\w./-]*\s.*(?:\s--?[a-zA-Z][\w-]*|\s\|\s|\s&&\s)/;
const CODE_LINE = [
  /[;{}]\s*$/, /=>/, /^\s*(?:const|let|var)\s+[\w{[][^=]*=/, /^\s*(?:import\s+.+\s+from\s|from\s+\S+\s+import\s|#include\b)/,
  /^\s*(?:async\s+)?(?:def|function)\s+\w*\s*\(/, /^\s*<\/?[a-z][^>]*>/i, /\bSELECT\b.+\bFROM\b/,
  /^\s*\[?\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/
];

// A cautious heuristic for automatic popups only. Opening the assistant from the
// menu or shortcut still works, so a wrong guess never blocks the user.
export function looksSensitive(text) {
  if (SECRET.some(pattern => pattern.test(text))) return true;
  const lines = text.split(/\r?\n/).filter(line => line.trim());
  const technical = lines.filter(line => {
    const value = line.trim();
    const sentence = /[.!?]$/.test(value);
    return CODE_LINE.some(pattern => pattern.test(line)) || (!sentence && (COMMAND.test(value) || FLAG_OR_PIPE.test(value)));
  });
  return technical.length > 0 && technical.length * 2 >= lines.length;
}

export function isAutomaticCheckCandidate(text, skipSensitive = true) {
  if (!text || text.length > 20_000 || isUrlOnlyText(text)) return false;
  let count = 0;
  for (const part of words.segment(text)) {
    if (part.isWordLike && /\p{L}/u.test(part.segment) && ++count > 3) return !(skipSensitive && looksSensitive(text));
  }
  return false;
}
