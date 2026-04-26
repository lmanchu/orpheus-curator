#!/usr/bin/env node

/**
 * Strategy Optimizer — auto-iterating content strategy engine
 *
 * Called on every curator run; analyzes recent post/reply data and
 * writes dynamic config overrides back to disk.
 *
 * Usage:
 *   optimize()                               — uses CURATOR_DATA_DIR env or default
 *   optimize({ baseDir: '/path/to/dir' })    — specify data directory
 */

const fs = require('fs');
const path = require('path');

const DEFAULT_BASE_DIR = process.env.CURATOR_DATA_DIR || require('path').join(require('os').homedir(), 'twitter-curator');

let OPTIMIZER_LOG = '';

function log(msg) {
  const ts = new Date().toISOString();
  const line = `[${ts}] [OPTIMIZER] ${msg}`;
  console.log(line);
  try {
    if (OPTIMIZER_LOG) fs.appendFileSync(OPTIMIZER_LOG, line + '\n');
  } catch {}
}

function loadJSON(filePath, fallback) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch { return fallback !== undefined ? fallback : []; }
}

function saveJSON(filePath, data) {
  fs.writeFileSync(filePath, JSON.stringify(data, null, 2));
}

function loadTrackedHandles(filePath) {
  try {
    const content = fs.readFileSync(filePath || process.env.TRACKED_ACCOUNTS_PATH || '', 'utf8');
    const handles = [];
    for (const line of content.split('\n')) {
      const match = line.match(/^@(\w+)/);
      if (match) handles.push(match[1].toLowerCase());
    }
    return handles;
  } catch { return []; }
}

/**
 * 主要優化邏輯 — 分析 + 自動修正
 * @param {Object} opts - { baseDir, trackedAccountsPath }
 * 返回動態 config overrides
 */
function optimize(opts = {}) {
  const BASE_DIR = opts.baseDir || DEFAULT_BASE_DIR;
  const trackedPath = opts.trackedAccountsPath || process.env.TRACKED_ACCOUNTS_PATH || null;
  OPTIMIZER_LOG = path.join(BASE_DIR, 'logs', 'optimizer.log');

  const DYNAMIC_CONFIG_PATH = path.join(BASE_DIR, 'dynamic-config.json');
  const LEARNED_BOTS_PATH = path.join(BASE_DIR, 'learned-bots.json');

  const label = process.env.TWITTER_HANDLE || 'curator';
  log(`=== ${label} Optimizer running (${BASE_DIR}) ===`);

  const postedTweets = loadJSON(path.join(BASE_DIR, 'posted-tweets.json'), []);
  const repliedTweets = loadJSON(path.join(BASE_DIR, 'replied-tweets.json'), []);
  const trackedHandles = loadTrackedHandles(trackedPath);
  const dynamicConfig = loadJSON(DYNAMIC_CONFIG_PATH, {});
  const learnedBots = loadJSON(LEARNED_BOTS_PATH, []);

  const weekAgo = new Date(Date.now() - 7 * 86400000).toISOString().slice(0, 10);
  const recentPosts = postedTweets.filter(t => (t.timestamp || '') >= weekAgo);
  const recentReplies = repliedTweets.filter(t => (t.timestamp || '') >= weekAgo);

  const adjustments = [];

  // ========================================
  // 1. AUTO-BAN overused openings
  // ========================================
  const openingCounts = {};
  for (const p of recentPosts) {
    const text = (p.text || '').toLowerCase();
    // Extract first 2 words as opening pattern
    const words = text.split(/\s+/).slice(0, 2).join(' ');
    if (words) {
      openingCounts[words] = (openingCounts[words] || 0) + 1;
    }
  }

  const runtimeBannedOpenings = dynamicConfig.runtimeBannedOpenings || [];
  const threshold = Math.max(3, recentPosts.length * 0.2); // >20% or >3 times

  for (const [opening, count] of Object.entries(openingCounts)) {
    if (count >= threshold && !runtimeBannedOpenings.includes(opening)) {
      runtimeBannedOpenings.push(opening);
      adjustments.push(`AUTO-BAN opening: "${opening}" (used ${count}x in 7d, >${(threshold).toFixed(0)} threshold)`);
      log(`🚫 Auto-banned opening: "${opening}" (${count}x)`);
    }
  }
  dynamicConfig.runtimeBannedOpenings = runtimeBannedOpenings;

  // ========================================
  // 2. AUTO-LEARN bot accounts from reply patterns
  // ========================================
  // Detect accounts we replied to that have bot-like characteristics
  const replyAuthors = {};
  for (const r of recentReplies) {
    const author = (r.tweetAuthor || r.author || '').toLowerCase();
    if (!replyAuthors[author]) replyAuthors[author] = { count: 0, texts: [] };
    replyAuthors[author].count++;
    if (r.originalText) replyAuthors[author].texts.push(r.originalText);
  }

  const botSignals = [
    /crypto|token|nft|defi|airdrop|web3|blockchain/i,
    /follow.*back|dm.*me|check.*out.*my/i,
    /🚀.*🚀|💰.*💰|🔥.*🔥/,  // Emoji spam
  ];

  for (const [author, data] of Object.entries(replyAuthors)) {
    // Skip already tracked accounts
    if (trackedHandles.some(h => author.includes(h))) continue;
    // Skip already known bots
    if (learnedBots.includes(author)) continue;

    // Check if their content matches bot patterns
    const allText = data.texts.join(' ');
    const botScore = botSignals.reduce((score, pattern) => {
      return score + (pattern.test(allText) ? 1 : 0);
    }, 0);

    // If handle looks bot-like AND content matches
    const handleBotScore = /bot|gpt|ai_|_ai|shill|pump|degen|alpha/i.test(author) ? 1 : 0;
    const totalScore = botScore + handleBotScore;

    if (totalScore >= 2) {
      learnedBots.push(author);
      adjustments.push(`AUTO-BLOCK bot: "${author}" (score: ${totalScore})`);
      log(`🤖 Auto-blocked bot: "${author}" (score: ${totalScore})`);
    }
  }
  saveJSON(LEARNED_BOTS_PATH, [...new Set(learnedBots)]);

  // ========================================
  // 3. TRACKED RATIO auto-correction
  // ========================================
  let trackedReplyCount = 0;
  for (const r of recentReplies) {
    const author = (r.tweetAuthor || r.author || '').toLowerCase();
    if (trackedHandles.some(h => author.includes(h))) trackedReplyCount++;
  }

  const trackedRatio = recentReplies.length > 0 ? trackedReplyCount / recentReplies.length : 0;

  if (trackedRatio < 0.4) {
    // Tracked ratio critically low — increase tracked batch size
    dynamicConfig.maxTrackedPerRound = 6;
    adjustments.push(`BOOST tracked: maxTrackedPerRound → 6 (ratio: ${(trackedRatio * 100).toFixed(1)}%, target: 60%)`);
    log(`📈 Boosting tracked priority: ratio at ${(trackedRatio * 100).toFixed(1)}%`);
  } else if (trackedRatio < 0.6) {
    dynamicConfig.maxTrackedPerRound = 5;
    adjustments.push(`MAINTAIN tracked: maxTrackedPerRound = 5 (ratio: ${(trackedRatio * 100).toFixed(1)}%)`);
  } else {
    dynamicConfig.maxTrackedPerRound = 4;
    adjustments.push(`STABLE tracked: ratio at ${(trackedRatio * 100).toFixed(1)}%, can reduce to 2/round`);
  }

  // ========================================
  // 4. TOPIC WEIGHT rebalancing (based on engagement)
  // ========================================
  // Count topic mentions in recent posts to detect over-concentration
  const topicSignals = {
    ai_heavy: /\bai\b|llm|model|neural|machine learning/i,
    startup_heavy: /founder|startup|fundrais|investor|vc\b/i,
    personal: /\bi\b.*learn|my experience|years ago|when i/i,
    technical: /deploy|architect|infrastruc|kubernetes|docker/i,
  };

  const topicCounts = {};
  for (const [topic, pattern] of Object.entries(topicSignals)) {
    topicCounts[topic] = recentPosts.filter(p => pattern.test(p.text || '')).length;
  }

  const totalPosts = recentPosts.length || 1;
  const aiRatio = topicCounts.ai_heavy / totalPosts;

  if (aiRatio > 0.6) {
    dynamicConfig.topicBoost = 'personal';  // Force more personal/diverse content
    adjustments.push(`REBALANCE topics: AI at ${(aiRatio * 100).toFixed(0)}%, boosting personal content`);
    log(`🔄 Topic rebalance: AI ${(aiRatio * 100).toFixed(0)}% → boosting personal`);
  } else {
    dynamicConfig.topicBoost = null;
  }

  // ========================================
  // 5. CONTENT STALENESS detection
  // ========================================
  // If recent posts use similar vocabulary, flag for freshness
  if (recentPosts.length >= 5) {
    const allWords = {};
    for (const p of recentPosts) {
      const words = (p.text || '').toLowerCase().split(/\s+/);
      for (const w of words) {
        if (w.length > 4) allWords[w] = (allWords[w] || 0) + 1;
      }
    }
    const overusedWords = Object.entries(allWords)
      .filter(([w, c]) => c >= recentPosts.length * 0.4)
      .map(([w]) => w);

    if (overusedWords.length > 3) {
      dynamicConfig.staleWords = overusedWords.slice(0, 10);
      adjustments.push(`STALE vocabulary: ${overusedWords.slice(0, 5).join(', ')} appear in 40%+ posts`);
      log(`📝 Stale words detected: ${overusedWords.slice(0, 5).join(', ')}`);
    } else {
      dynamicConfig.staleWords = [];
    }
  }

  // ========================================
  // Save dynamic config
  // ========================================
  dynamicConfig.lastOptimized = new Date().toISOString();
  dynamicConfig.adjustments = adjustments;
  saveJSON(DYNAMIC_CONFIG_PATH, dynamicConfig);

  log(`=== Optimizer done: ${adjustments.length} adjustments ===`);
  for (const a of adjustments) log(`  → ${a}`);

  return dynamicConfig;
}

// Export for use in twitter-curator.js
module.exports = { optimize, loadJSON: (p) => loadJSON(p, null) };

// If run directly, execute and print
if (require.main === module) {
  // Support: node hermes-optimizer.js [baseDir]
  const baseDir = process.argv[2] || DEFAULT_BASE_DIR;
  const result = optimize({ baseDir });
  console.log('\n--- Dynamic Config ---');
  console.log(JSON.stringify(result, null, 2));
}
