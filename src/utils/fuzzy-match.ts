/**
 * Lightweight case-insensitive subsequence path matcher and ranker.
 */

export interface FuzzyMatchResult { path: string; score: number }

function findContiguousIndex(haystack: string[], needle: string[]): number {
  const maxStart = haystack.length - needle.length;
  for (let start = 0; start <= maxStart; start++) {
    let matched = true;
    for (let offset = 0; offset < needle.length; offset++) {
      if (haystack[start + offset] !== needle[offset]) {
        matched = false;
        break;
      }
    }
    if (matched) return start;
  }
  return -1;
}

function isAscii(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) > 0x7f) return false;
  }
  return true;
}

interface CompiledFuzzyToken {
  lower: string;
  isAscii: boolean;
  hasSlash: boolean;
  chars: string[] | null;
}

function compileFuzzyTokens(query: string): CompiledFuzzyToken[] | null {
  const trimmed = query.trim().replace(/\\/g, "/");
  if (!trimmed) return null;
  const rawTokens = trimmed.split(/\s+/).filter(Boolean);
  if (rawTokens.length === 0) return null;
  return rawTokens.map((token) => {
    const rawAscii = isAscii(token);
    const lower = token.toLowerCase();
    const ascii = rawAscii && isAscii(lower);
    return {
      lower,
      isAscii: ascii,
      hasSlash: lower.includes("/"),
      chars: ascii ? null : [...lower],
    };
  });
}

function subsequenceCostPrepared(
  queryLower: string,
  queryIsAscii: boolean,
  queryChars: string[] | null,
  targetLower: string,
  targetIsAscii: boolean,
  targetChars: string[] | null,
): number | undefined {
  if (!queryLower) return 2147483647;

  // Zero-allocation ASCII fast path (covers ~99.9% of source file paths)
  if (queryIsAscii && targetIsAscii) {
    const contiguousAt = targetLower.indexOf(queryLower);
    if (contiguousAt >= 0) {
      return contiguousAt === 0 ? -100 : -60 + Math.min(25, contiguousAt);
    }
    let cursor = 0;
    let first = -1;
    let last = -1;
    const hLen = targetLower.length;
    for (let i = 0; i < queryLower.length; i++) {
      const targetCode = queryLower.charCodeAt(i);
      while (cursor < hLen && targetLower.charCodeAt(cursor) !== targetCode) cursor++;
      if (cursor === hLen) return undefined;
      if (first < 0) first = cursor;
      last = cursor++;
    }
    return Math.max(0, last - first + 1 - queryLower.length) - (first === 0 ? 20 : 0);
  }

  const lowered = targetChars ?? [...targetLower];
  const query = queryChars ?? [...queryLower];
  const contiguousAt = findContiguousIndex(lowered, query);
  if (contiguousAt >= 0) {
    return contiguousAt === 0 ? -100 : -60 + Math.min(25, contiguousAt);
  }
  let cursor = 0;
  let first = -1;
  let last = -1;
  for (const ch of query) {
    while (cursor < lowered.length && lowered[cursor] !== ch) cursor++;
    if (cursor === lowered.length) return undefined;
    if (first < 0) first = cursor;
    last = cursor++;
  }
  return Math.max(0, last - first + 1 - query.length) - (first === 0 ? 20 : 0);
}

/** Compute subsequence span cost (smaller is better); operates on Unicode code points. */
export function subsequenceCost(needle: string, haystack: string): number | undefined {
  if (!needle) return 2147483647;
  const needleLower = needle.toLowerCase();
  const haystackLower = haystack.toLowerCase();
  const needleAscii = isAscii(needle) && isAscii(needleLower);
  const haystackAscii = isAscii(haystack) && isAscii(haystackLower);
  return subsequenceCostPrepared(
    needleLower,
    needleAscii,
    null,
    haystackLower,
    haystackAscii,
    null,
  );
}

// Higher-is-better path ranking score, with -1 as the non-match sentinel.
function scorePreparedSubsequence(
  token: CompiledFuzzyToken,
  targetLower: string,
  targetIsAscii: boolean,
  targetChars: string[] | null,
): number {
  const cost = subsequenceCostPrepared(
    token.lower,
    token.isAscii,
    token.chars,
    targetLower,
    targetIsAscii,
    targetChars,
  );
  return cost === undefined ? -1 : Math.max(1, 1000 - cost);
}

function scoreCompiledFuzzyPath(
  tokens: CompiledFuzzyToken[],
  candidatePosix: string,
): number {
  const candidateLower = candidatePosix.toLowerCase();
  const candidateAscii = isAscii(candidatePosix) && isAscii(candidateLower);
  const slashIdx = candidatePosix.lastIndexOf("/");

  let basenameLower: string;
  let basenameAscii: boolean;
  if (candidateAscii) {
    basenameLower = slashIdx === -1 ? candidateLower : candidateLower.slice(slashIdx + 1);
    basenameAscii = true;
  } else {
    const basename = slashIdx === -1 ? candidatePosix : candidatePosix.slice(slashIdx + 1);
    basenameLower = basename.toLowerCase();
    basenameAscii = isAscii(basename) && isAscii(basenameLower);
  }

  let candidateChars: string[] | null = null;
  let basenameChars: string[] | null = null;

  let totalScore = 0;
  for (const token of tokens) {
    if ((!token.isAscii || !candidateAscii) && candidateChars === null) {
      candidateChars = [...candidateLower];
    }
    const fullScore = scorePreparedSubsequence(
      token,
      candidateLower,
      candidateAscii,
      candidateChars,
    );
    if (fullScore < 0) return -1;

    let baseScore = -1;
    if (!token.hasSlash) {
      if ((!token.isAscii || !basenameAscii) && basenameChars === null) {
        basenameChars = [...basenameLower];
      }
      baseScore = scorePreparedSubsequence(
        token,
        basenameLower,
        basenameAscii,
        basenameChars,
      );
    }
    // Matching the filename itself gets a strong boost over matching parent dirs only
    totalScore += baseScore >= 0 ? Math.max(fullScore, baseScore + 45) : fullScore;
    if (basenameLower === token.lower) totalScore += 60;
  }

  return totalScore;
}

export function fuzzyScorePath(query: string, candidatePosix: string): number {
  const tokens = compileFuzzyTokens(query);
  if (!tokens) return -1;
  return scoreCompiledFuzzyPath(tokens, candidatePosix);
}

export function rankFuzzyPaths(
  query: string,
  candidates: string[],
  maxResults: number,
): { matches: FuzzyMatchResult[]; totalMatched: number } {
  const tokens = compileFuzzyTokens(query);
  if (!tokens) return { matches: [], totalMatched: 0 };
  const scored: FuzzyMatchResult[] = [];
  for (const candidate of candidates) {
    const score = scoreCompiledFuzzyPath(tokens, candidate);
    if (score >= 0) scored.push({ path: candidate, score });
  }
  scored.sort((a, b) => b.score - a.score || a.path.length - b.path.length || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return {
    matches: scored.slice(0, maxResults),
    totalMatched: scored.length,
  };
}
