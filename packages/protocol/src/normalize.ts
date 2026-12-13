import { CONFUSABLES_ENTRIES } from "./confusables.generated.js";

const CONFUSABLE_MAP: ReadonlyMap<string, string> = new Map(CONFUSABLES_ENTRIES);

const FORMAT_CHAR_RE = /\p{Cf}/gu;
const COMBINING_MARK_RE = /\p{M}/u;
const LGC_LETTER_RE = /[\p{Script=Latin}\p{Script=Greek}\p{Script=Cyrillic}]/u;
const LETTER_OR_DIGIT_RE = /[\p{L}\p{N}]/u;
const WORD_CHAR_RE = /[\p{L}\p{N}\p{M}]/u;

/**
 * Strips invisible format characters (\p{Cf}) and performs script-aware
 * combining-mark removal (P-7 / S-8):
 * - Marks attached to Latin/Greek/Cyrillic letters (after NFD) or orphan marks
 *   (not preceded by a non-LGC letter) are stripped.
 * - Marks on Indic, Arabic, Thai, etc. scripts (e.g. Devanagari vowel signs
 *   and viramas) are preserved so distinct words remain distinct.
 */
export function stripInvisibleAndLgcMarks(input: string): string {
  const nfd = input.normalize("NFKC").replace(FORMAT_CHAR_RE, "").normalize("NFD");
  let out = "";
  let keepFollowingMarks = false;

  for (const ch of nfd) {
    if (COMBINING_MARK_RE.test(ch)) {
      if (keepFollowingMarks) {
        out += ch;
      }
      continue;
    }
    if (LETTER_OR_DIGIT_RE.test(ch) && !LGC_LETTER_RE.test(ch)) {
      // Non-LGC letter/digit (e.g. Devanagari, Arabic, Thai): preserve its combining marks
      keepFollowingMarks = /\p{L}/u.test(ch);
    } else {
      keepFollowingMarks = false;
    }
    out += ch;
  }
  return out.normalize("NFC");
}

function applyConfusablesSkeleton(input: string): string {
  let out = "";
  for (const ch of input) {
    out += CONFUSABLE_MAP.get(ch) ?? ch;
  }
  return out;
}

/**
 * Normalizes a word or guess token per CLAUDE.md s5 + P-7:
 * NFKC -> strip \p{Cf} + script-aware \p{M} -> case-fold -> UTS #39 skeleton
 * -> strip LGC marks introduced by skeleton -> case-fold -> keep letters/digits/kept marks.
 */
export function norm(input: string): string {
  const stage1 = stripInvisibleAndLgcMarks(input).toLowerCase();
  const skeleton = applyConfusablesSkeleton(stage1);
  const stage2 = stripInvisibleAndLgcMarks(skeleton).toLowerCase();
  let out = "";
  for (const ch of stage2) {
    if (WORD_CHAR_RE.test(ch)) {
      out += ch;
    }
  }
  return out;
}

/**
 * Collapses consecutive runs of > k identical Unicode codepoints down to k.
 */
export function collapseRuns(input: string, k: number): string {
  let out = "";
  let prev = "";
  let run = 0;
  for (const ch of input) {
    if (ch === prev) {
      run++;
    } else {
      prev = ch;
      run = 1;
    }
    if (run <= k) {
      out += ch;
    }
  }
  return out;
}

export function hasDoubleLetter(input: string): boolean {
  let prev = "";
  for (const ch of input) {
    if (ch === prev) return true;
    prev = ch;
  }
  return false;
}

export function solveGuess(guess: string, secretWord: string): boolean {
  const a = norm(guess);
  const b = norm(secretWord);
  if (a.length === 0 || b.length === 0) return false;
  if (collapseRuns(a, 2) === collapseRuns(b, 2)) {
    return true;
  }
  return !hasDoubleLetter(b) && collapseRuns(a, 1) === collapseRuns(b, 1);
}

/**
 * Optimal String Alignment (restricted Damerau-Levenshtein) distance over Unicode codepoints.
 */
export function damerauLevenshtein(aStr: string, bStr: string): number {
  const a = Array.from(aStr);
  const b = Array.from(bStr);
  const m = a.length;
  const n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;

  const dp: number[][] = Array.from({ length: m + 1 }, () => new Array<number>(n + 1).fill(0));
  for (let i = 0; i <= m; i++) dp[i]![0] = i;
  for (let j = 0; j <= n; j++) dp[0]![j] = j;

  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      let val = Math.min(dp[i - 1]![j]! + 1, dp[i]![j - 1]! + 1, dp[i - 1]![j - 1]! + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        val = Math.min(val, dp[i - 2]![j - 2]! + cost);
      }
      dp[i]![j] = val;
    }
  }
  return dp[m]![n]!;
}

/**
 * D-004 close-whisper threshold:
 * - <= 3 chars: 0 (never "Close!")
 * - 4-5 chars: <= 1
 * - 6+ chars: <= 2
 */
export function closeThresholdForLength(codePointLength: number): number {
  if (codePointLength <= 3) return 0;
  if (codePointLength <= 5) return 1;
  return 2;
}

export function isCloseGuess(guess: string, secretWord: string): boolean {
  if (solveGuess(guess, secretWord)) return false;
  const a = norm(guess);
  const b = norm(secretWord);
  if (a.length === 0 || b.length === 0) return false;
  const threshold = closeThresholdForLength(Array.from(b).length);
  if (threshold === 0) return false;
  return damerauLevenshtein(a, b) <= threshold;
}

/**
 * Tokenizes a message after stripping \p{Cf} and LGC combining marks, splitting on
 * non-word separators so punctuation/spaces inside "c.a.t" or "c a t" yield single-char tokens
 * while keeping "ca\u200bt" as one token "cat".
 */
function tokenizeNormalized(message: string): string[] {
  const cleaned = stripInvisibleAndLgcMarks(message);
  const rawTokens: string[] = [];
  let current = "";
  for (const ch of cleaned) {
    if (WORD_CHAR_RE.test(ch)) {
      current += ch;
    } else if (current.length > 0) {
      const n = norm(current);
      if (n.length > 0) rawTokens.push(n);
      current = "";
    }
  }
  if (current.length > 0) {
    const n = norm(current);
    if (n.length > 0) rawTokens.push(n);
  }
  return rawTokens;
}

/**
 * O-1 spoiler guard: checks whether a chat message reveals the secret word
 * via exact/obfuscated token match, multi-word token window, or letter-spaced
 * single-character token runs (e.g. "c a t", "c.a.t") without false-positiving
 * on unrelated substrings like "education" for "cat".
 */
export function containsSpoiler(message: string, secretWord: string): boolean {
  const targetNorm = norm(secretWord);
  if (targetNorm.length === 0) return false;
  if (solveGuess(message, secretWord)) return true;

  const tokens = tokenizeNormalized(message);
  if (tokens.length === 0) return false;

  // 1. Token-level and multi-word window match
  const secretTokenCount = Math.max(1, tokenizeNormalized(secretWord).length);
  for (let i = 0; i < tokens.length; i++) {
    if (solveGuess(tokens[i]!, secretWord)) {
      return true;
    }
    if (secretTokenCount > 1 && i + secretTokenCount <= tokens.length) {
      const joined = tokens.slice(i, i + secretTokenCount).join("");
      if (solveGuess(joined, secretWord)) {
        return true;
      }
    }
  }

  // 2. Letter-spacing / separator-splitting rule: runs of >= 2 consecutive 1-codepoint tokens
  let runStart = -1;
  for (let i = 0; i <= tokens.length; i++) {
    const tok = i < tokens.length ? tokens[i]! : "";
    const isSingle = tok.length > 0 && Array.from(tok).length === 1;
    if (isSingle) {
      if (runStart === -1) runStart = i;
    } else if (runStart !== -1) {
      if (i - runStart >= 2) {
        for (let a = runStart; a < i - 1; a++) {
          let acc = tokens[a]!;
          for (let b = a + 1; b < i; b++) {
            acc += tokens[b]!;
            if (solveGuess(acc, secretWord)) {
              return true;
            }
          }
        }
      }
      runStart = -1;
    }
  }

  return false;
}
