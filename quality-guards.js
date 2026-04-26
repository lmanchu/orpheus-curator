#!/usr/bin/env node

/**
 * Quality Guards for Twitter Curator
 * P0 reputation risk mitigation — 2026-02-27
 *
 * Guards:
 * 1. Dedup Guard — reject duplicate tweets before posting
 * 2. Prompt Leak Filter — reject content with system prompt fragments
 * 3. Parrot Filter — reject replies that parrot the original tweet
 * 4. Factual Claim Guard — block unverified milestone numbers
 * 5. "After X years" Consistency — normalize year claims
 */

const fs = require('fs');
const path = require('path');

// ========================================
// 1. DEDUP GUARD
// ========================================

/**
 * Check if a tweet text is a duplicate of recently posted tweets.
 * Uses normalized substring matching + Jaccard similarity.
 *
 * @param {string} text - The tweet text to check
 * @param {string} postedTweetsPath - Path to posted-tweets.json
 * @param {number} lookbackHours - How many hours back to check (default 72)
 * @returns {{ isDuplicate: boolean, reason: string|null, matchedText: string|null }}
 */
function dedupGuard(text, postedTweetsPath, lookbackHours = 72) {
  if (!text || !postedTweetsPath) {
    return { isDuplicate: false, reason: null, matchedText: null };
  }

  let postedTweets = [];
  try {
    if (fs.existsSync(postedTweetsPath)) {
      postedTweets = JSON.parse(fs.readFileSync(postedTweetsPath, 'utf-8'));
    }
  } catch (e) {
    console.log(`[DEDUP] Failed to read posted-tweets.json: ${e.message}`);
    return { isDuplicate: false, reason: null, matchedText: null };
  }

  const cutoff = Date.now() - (lookbackHours * 60 * 60 * 1000);
  const recentTweets = postedTweets.filter(t => {
    const ts = t.timestamp ? new Date(t.timestamp).getTime() : 0;
    return ts > cutoff;
  });

  const normalizedNew = normalize(text);

  for (const tweet of recentTweets) {
    const normalizedOld = normalize(tweet.text);

    // Exact match after normalization
    if (normalizedNew === normalizedOld) {
      return {
        isDuplicate: true,
        reason: 'exact match (normalized)',
        matchedText: tweet.text.substring(0, 80)
      };
    }

    // Substring containment (one contains 80%+ of the other)
    if (normalizedNew.length > 20 && normalizedOld.length > 20) {
      if (normalizedOld.includes(normalizedNew) || normalizedNew.includes(normalizedOld)) {
        return {
          isDuplicate: true,
          reason: 'substring containment',
          matchedText: tweet.text.substring(0, 80)
        };
      }
    }

    // Jaccard similarity > 0.45
    const sim = jaccardSimilarity(normalizedNew, normalizedOld);
    if (sim > 0.45) {
      return {
        isDuplicate: true,
        reason: `high similarity (${(sim * 100).toFixed(0)}%)`,
        matchedText: tweet.text.substring(0, 80)
      };
    }
  }

  return { isDuplicate: false, reason: null, matchedText: null };
}


// ========================================
// 2. PROMPT LEAK FILTER
// ========================================

const PROMPT_LEAK_PATTERNS = [
  // System prompt fragments (case-insensitive matching)
  'we need to reply',
  'we need to produce',
  'we need to respond',
  'we need to write',
  'we need to create',
  'max 280 characters',
  'brand voice',
  'as lman',
  'startup builder',
  'no hashtags, conversational',
  'reply must be',
  'output only the tweet',
  'write a tweet as',
  'write a reply to',
  'you are lman',
  'cofunder of irisgo',
  'cofounder of irisgo',
  'on-device ai butler',
  'engagement hook',
  'engagement strategy',
  'hook pattern',
  'sycophantic',
  'no corporate jargon',
  'no first-person',
  'challenge mainstream',
  'product philosophy',
  'let me analyze',
  'let me think about',
  'step 1:',
  'step 2:',
  'requirements:',
  'instructions:',
  'format your response',
  'english only',
  'characters max',
  'max 280',
  'anime otaku, scifi nerd',
  'taiwanese founder, anime',
  'passionate anime',
  'enthusiastic fan',
  'express genuine appreciation',
  'be friendly and relatable',
  'share what you love',
  'get noticed by',
  'strategic reply',
  'influential person',
  'thought-provoking question',
  'contrarian insight',
  'we should reply',
  'this is explicit',
  'sexual content',
  'not allowed',
  'check policy',
  'no hashtags',
  'no meta-commentary',
];

/**
 * Check if generated content contains leaked system prompt fragments.
 *
 * @param {string} text - The generated content
 * @returns {{ isLeaked: boolean, pattern: string|null }}
 */
function promptLeakFilter(text) {
  if (!text) return { isLeaked: false, pattern: null };

  const lower = text.toLowerCase();

  for (const pattern of PROMPT_LEAK_PATTERNS) {
    if (lower.includes(pattern)) {
      return { isLeaked: true, pattern };
    }
  }

  // Regex patterns for more complex detection
  const regexPatterns = [
    /\b(tweet|reply)\s+(must|should)\s+be\b/i,
    /\bwrite\s+(in|as|a)\b.*\b(english|chinese|persona)\b/i,
    /\bdo\s+not\s+(use|mention|include)\b/i,
    /\bcritical\s*(rules?|instructions?)\b/i,
    /\bvoice\s+rules?\b/i,
  ];

  for (const re of regexPatterns) {
    if (re.test(text)) {
      return { isLeaked: true, pattern: re.source };
    }
  }

  return { isLeaked: false, pattern: null };
}


// ========================================
// 3. PARROT FILTER
// ========================================

/**
 * For replies: reject if >50% of the reply text matches the original tweet.
 * Uses word-level Jaccard similarity.
 *
 * @param {string} replyText - The generated reply
 * @param {string} originalTweet - The tweet being replied to
 * @param {number} threshold - Similarity threshold (default 0.5)
 * @returns {{ isParrot: boolean, similarity: number }}
 */
function parrotFilter(replyText, originalTweet, threshold = 0.5) {
  if (!replyText || !originalTweet) {
    return { isParrot: false, similarity: 0 };
  }

  const sim = jaccardSimilarity(normalize(replyText), normalize(originalTweet));

  return {
    isParrot: sim > threshold,
    similarity: sim
  };
}


// ========================================
// 4. FACTUAL CLAIM GUARD
// ========================================

/**
 * Block tweets containing unverified milestone numbers.
 * Pattern: digits followed by M/K + users/downloads/installs/customers
 *
 * @param {string} text - The tweet text
 * @returns {{ hasUnverifiedClaim: boolean, claim: string|null }}
 */
function factualClaimGuard(text) {
  if (!text) return { hasUnverifiedClaim: false, claim: null };

  // Match patterns like "10M users", "500K downloads", "1.5M installs"
  const claimPattern = /\d+(?:\.\d+)?\s*[MmKk]\s*(?:\+\s*)?(?:users?|downloads?|installs?|customers?|subscribers?|DAU|MAU|active\s+users?)/i;
  const match = text.match(claimPattern);

  if (match) {
    return {
      hasUnverifiedClaim: true,
      claim: match[0]
    };
  }

  // Also catch "over/more than X million/thousand users"
  const verbosePattern = /(?:over|more than|nearly|almost|reached?)\s+\d+(?:\.\d+)?\s*(?:million|thousand|mil|k)\s*(?:users?|downloads?|installs?|customers?|subscribers?)/i;
  const verboseMatch = text.match(verbosePattern);

  if (verboseMatch) {
    return {
      hasUnverifiedClaim: true,
      claim: verboseMatch[0]
    };
  }

  return { hasUnverifiedClaim: false, claim: null };
}


// ========================================
// 5. "AFTER X YEARS" CONSISTENCY
// ========================================

/**
 * Normalize "After X years" claims:
 * - IrisGo is ~2 years old (founded ~2024)
 * - Lman has ~10 years in tech (conservative)
 * - "After X years of building" → enforce consistency
 *
 * @param {string} text - The tweet text
 * @returns {{ text: string, wasNormalized: boolean, original: string|null }}
 */
function normalizeYearClaims(text) {
  if (!text) return { text, wasNormalized: false, original: null };

  const original = text;
  let wasNormalized = false;

  // "After X years of building IrisGo" → cap at 2
  // Track positions already matched by IrisGo-specific patterns to avoid double-matching
  const irisgoMatched = new Set();
  text = text.replace(
    /(?:after|over|nearly)\s+(\d+)\s+years?\s+(?:of\s+)?(?:building|developing|working\s+on|creating)\s+(?:IrisGo|irisgo|Iris\s*Go)/gi,
    (match, years, offset) => {
      irisgoMatched.add(offset);
      const n = parseInt(years);
      if (n > 3) {
        wasNormalized = true;
        return match.replace(/\d+/, '2');
      }
      return match;
    }
  );

  // "X years ago, I started..." for IrisGo specifically
  text = text.replace(
    /(\d+)\s+years?\s+ago[,.]?\s+(?:I\s+)?(?:started|founded|launched|began)\s+(?:IrisGo|irisgo)/gi,
    (match, years, offset) => {
      irisgoMatched.add(offset);
      const n = parseInt(years);
      if (n > 3) {
        wasNormalized = true;
        return match.replace(/\d+/, '2');
      }
      return match;
    }
  );

  // "After X years in tech/startups/AI" — general career claims
  // Skip if already matched by IrisGo-specific pattern above
  // Note: "building" alone (without IrisGo) counts as general career
  text = text.replace(
    /(?:after|over|nearly|with)\s+(\d+)\s+years?\s+(?:of\s+)?(?:in\s+)?(?:tech|startups?|AI|software|building|the\s+industry)/gi,
    (match, years, offset) => {
      // Skip if this overlaps with an IrisGo-specific match
      for (const pos of irisgoMatched) {
        if (Math.abs(offset - pos) < match.length + 20) return match;
      }
      const n = parseInt(years);
      // Allow 8-12 for general tech career, flag anything wildly off
      if (n > 15 || n < 3) {
        wasNormalized = true;
        return match.replace(/\d+/, '10');
      }
      return match;
    }
  );

  return {
    text,
    wasNormalized,
    original: wasNormalized ? original : null
  };
}


// ========================================
// COMBINED GUARD: Run all checks
// ========================================

/**
 * Run all quality guards on a piece of content before posting.
 *
 * @param {string} text - The content to check
 * @param {Object} options
 * @param {string} options.postedTweetsPath - Path to posted-tweets.json
 * @param {string} options.originalTweet - Original tweet (for reply parrot check)
 * @param {boolean} options.isReply - Whether this is a reply
 * @returns {{ pass: boolean, text: string, rejections: string[] }}
 */
function runAllGuards(text, options = {}) {
  const rejections = [];

  if (!text) {
    return { pass: false, text: '', rejections: ['empty content'] };
  }

  // 1. Prompt Leak Filter
  const leak = promptLeakFilter(text);
  if (leak.isLeaked) {
    rejections.push(`[PROMPT_LEAK] Detected: "${leak.pattern}"`);
    console.log(`[QUALITY_GUARD] ❌ Prompt leak: "${leak.pattern}" in: "${text.substring(0, 100)}..."`);
  }

  // 2. Factual Claim Guard
  const claim = factualClaimGuard(text);
  if (claim.hasUnverifiedClaim) {
    rejections.push(`[FACTUAL_CLAIM] Unverified: "${claim.claim}"`);
    console.log(`[QUALITY_GUARD] ❌ Unverified claim: "${claim.claim}" in: "${text.substring(0, 100)}..."`);
  }

  // 3. Dedup Guard
  if (options.postedTweetsPath) {
    const dedup = dedupGuard(text, options.postedTweetsPath);
    if (dedup.isDuplicate) {
      rejections.push(`[DEDUP] ${dedup.reason}: "${dedup.matchedText}..."`);
      console.log(`[QUALITY_GUARD] ❌ Duplicate (${dedup.reason}): "${text.substring(0, 60)}..." matches "${dedup.matchedText}..."`);
    }
  }

  // 4. Parrot Filter (replies only)
  if (options.isReply && options.originalTweet) {
    const parrot = parrotFilter(text, options.originalTweet);
    if (parrot.isParrot) {
      rejections.push(`[PARROT] ${(parrot.similarity * 100).toFixed(0)}% overlap with original tweet`);
      console.log(`[QUALITY_GUARD] ❌ Parrot reply (${(parrot.similarity * 100).toFixed(0)}% overlap): "${text.substring(0, 80)}..."`);
    }
  }

  // 5. "After X years" normalization (fix, don't reject)
  const yearFix = normalizeYearClaims(text);
  if (yearFix.wasNormalized) {
    console.log(`[QUALITY_GUARD] ⚠️ Year claim normalized: "${yearFix.original?.substring(0, 80)}" → "${yearFix.text.substring(0, 80)}"`);
    text = yearFix.text;
  }

  return {
    pass: rejections.length === 0,
    text,
    rejections
  };
}


// ========================================
// UTILITY FUNCTIONS
// ========================================

function normalize(text) {
  if (!text) return '';
  return text
    .toLowerCase()
    .replace(/[\s\n\r\t]+/g, ' ')
    .replace(/[^\w\s]/g, '')
    .trim();
}

function jaccardSimilarity(str1, str2) {
  if (!str1 || !str2) return 0;
  const words1 = new Set(str1.split(/\s+/).filter(w => w.length > 2));
  const words2 = new Set(str2.split(/\s+/).filter(w => w.length > 2));
  const intersection = new Set([...words1].filter(x => words2.has(x)));
  const union = new Set([...words1, ...words2]);
  return union.size > 0 ? intersection.size / union.size : 0;
}


// ========================================
// EXPORTS
// ========================================

module.exports = {
  // Individual guards
  dedupGuard,
  promptLeakFilter,
  parrotFilter,
  factualClaimGuard,
  normalizeYearClaims,
  // Combined
  runAllGuards,
  // Constants (for testing)
  PROMPT_LEAK_PATTERNS,
};
