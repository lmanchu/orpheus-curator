#!/usr/bin/env node

/**
 * Content Generator for Twitter Curator
 * 使用 Gemini AI 生成符合 Persona 的推文和回覆
 */

require('dotenv').config();

const { execSync } = require('child_process');
const fs = require('fs');

// Optional local utilities — external to this repo.
// Drop your own implementations into ./utils/ or leave as no-ops.
let localTracker = { track: () => {} };
try { localTracker = require('./utils/local-model-token-tracker'); } catch (_) {}

let guardInput = (x) => x;
try { ({ guardInput } = require('./utils/injection-guard')); } catch (_) {}

let humanizeText = (x) => x;
let detectAIPatterns = () => [];
try { ({ humanize: humanizeText, detectAIPatterns } = require('./utils/humanizer')); } catch (_) {}

// Load config with CURATOR_CONFIG support (same pattern as twitter-curator.js)
const config = process.env.CURATOR_CONFIG
  ? require(process.env.CURATOR_CONFIG)
  : require('./config');

// 2026-02-13: Read AI model config from config.AI_CONFIG (single source of truth)
const AI_MODELS = (() => {
  const ai = config.AI_CONFIG || {};
  const cp = ai.cliproxy || {};
  const m = cp.models || {};
  return {
    url: cp.url || process.env.CLIPROXY_URL || 'http://127.0.0.1:8317',
    key: cp.key || process.env.CLIPROXY_API_KEY   // required — set CLIPROXY_API_KEY in .env,
    primary: process.env.TWITTER_MODEL || m.primary || 'gemini-2.5-flash',
    fallback: m.fallback || 'glm-4.7',
    ollama: (ai.ollama && ai.ollama.models) || ['qwen3.5:35b-a3b'],
  };
})();

// Helper: get persona display name from config
function getPersonaDisplayName() {
  if (config.DELEGATE_MODE && config.DELEGATE_MODE.target_account) {
    return config.DELEGATE_MODE.target_account;
  }
  return process.env.PERSONA_NAME || 'You';
}

// Helper: get language instruction based on config
function getLanguageInstruction() {
  if (config.LANGUAGE === 'english') {
    return '- Write in English only';
  } else if (config.LANGUAGE === 'chinese') {
    return '- Write in Traditional Chinese (繁體中文) only';
  }
  // Default: bilingual
  return '- Write in BOTH English AND Traditional Chinese (雙語): English first, then Chinese translation on new line';
}

// Helper: get multilingual instruction for original posts based on topic
function getMultilingualInstruction(topic) {
  if (!config.MULTILINGUAL?.enabled) {
    return getLanguageInstruction();
  }

  const topicUpper = (topic || '').toUpperCase();

  if (topicUpper.startsWith('JAPANESE:')) {
    return `- Write ENTIRELY in Japanese (日本語). Natural, native-level Japanese — not textbook Japanese.
- You may include 1-2 English words if they're commonly used in Japanese (like カタカナ英語)
- Show your fluency and cultural understanding`;
  }
  if (topicUpper.startsWith('SPANISH:')) {
    return `- Write ENTIRELY in Spanish. Natural, conversational Spanish.
- Show genuine comfort with the language — not Google Translate output`;
  }
  if (topicUpper.startsWith('FRENCH:')) {
    return `- Write ENTIRELY in French. Natural, thoughtful French.
- Show genuine comfort with the language — philosophical tone fits well`;
  }
  if (topicUpper.startsWith('GERMAN:')) {
    return `- Write ENTIRELY in German. Natural German, you worked at German companies.
- Reference your experience with German engineering/business culture if relevant`;
  }

  // Default: English for non-multilingual topics
  return '- Write in English only';
}

// ========================================
// 🔄 重複內容檢測
// ========================================

/**
 * 計算兩個字串的相似度 (Jaccard similarity on words)
 */
function calculateSimilarity(str1, str2) {
  if (!str1 || !str2) return 0;

  const words1 = new Set(str1.toLowerCase().split(/\s+/).filter(w => w.length > 2));
  const words2 = new Set(str2.toLowerCase().split(/\s+/).filter(w => w.length > 2));

  const intersection = new Set([...words1].filter(x => words2.has(x)));
  const union = new Set([...words1, ...words2]);

  return union.size > 0 ? intersection.size / union.size : 0;
}

/**
 * 載入最近發文記錄
 */
function loadRecentPosts(postsFile, limit = 30) {
  try {
    const fs = require('fs');
    if (!fs.existsSync(postsFile)) return [];

    const data = JSON.parse(fs.readFileSync(postsFile, 'utf-8'));
    // 取最近 N 篇
    return data.slice(-limit).map(p => p.text).filter(Boolean);
  } catch (error) {
    console.warn('[WARN] Failed to load recent posts:', error.message);
    return [];
  }
}

/**
 * 提取文本的開頭模式 (前 N 個詞)
 * @param {string} text - 文本
 * @param {number} n - 詞數 (預設 4)
 * @returns {string} 開頭模式
 */
function extractOpeningPattern(text, n = 4) {
  if (!text) return '';
  const words = text.toLowerCase().split(/\s+/).slice(0, n);
  return words.join(' ');
}

/**
 * 檢查開頭模式是否重複
 * @param {string} newContent - 新內容
 * @param {string[]} recentPosts - 最近發文列表
 * @param {number} maxRepeat - 允許的最大重複次數 (預設 2)
 * @returns {boolean} true 如果開頭模式重複過多
 */
function isOpeningPatternOverused(newContent, recentPosts, maxRepeat = 2) {
  const newOpening = extractOpeningPattern(newContent);
  if (!newOpening) return false;

  let count = 0;
  for (const post of recentPosts) {
    const postOpening = extractOpeningPattern(post);
    if (newOpening === postOpening) {
      count++;
    }
  }

  if (count >= maxRepeat) {
    console.log(`[DUPLICATE] Opening pattern "${newOpening}..." used ${count} times already. Rejecting.`);
    return true;
  }
  return false;
}

/**
 * 硬編碼的禁用開頭模式
 * 這些模式已被過度使用，AI 不應該再用
 */
const BANNED_OPENING_PATTERNS = [
  // 2026-02-12: 這三個模板佔了 66% 的推文，殺掉
  'everyone',          // 41% of tweets: "Everyone says/pushes/chases/thinks..."
  'most ',             // 25% of tweets: "Most founders/teams/think..."
  'the real ',         // Used as opening: "The real game-changer..."
  'nobody talks about',
  'unpopular opinion:',
  'hot take:',
  // IrisGo 品牌保護
  'we at irisgo',
  'at irisgo we',
  'irisgo believes that',
];

/**
 * 過度使用的 n-gram 短語（3-4 詞組）
 * 這些短語在最近的推文中反覆出現，需要避免
 */
const OVERUSED_PHRASES = [
  'your data to',
  'ai needs your data',
  'needs your data',
  'we built the opposite',
  'we believe the opposite',
  'we chose differently',
  'privacy first',
  'on-device ai',
  'cloud dependence',
  'data sovereignty',
  // 2026-02-12: 公式化 "the real [X]" 結構
  'the real game',
  'the real shift',
  'the real advantage',
  'the real evolution',
  'the real revolution',
  'the real challenge',
  'the real opportunity',
  'that\'s missing the point',
  'here\'s what actually',
  'here\'s the thing',
  // 2026-03-03: 概念層級禁用 — "AI 靠你的數據賺錢" 框架
  // 字詞雖不同，概念相同，每週不能超過 2 次
  'profits from your data',
  'business model relies on your data',
  'loyal to you',
  'truly serves its owner',
  'serves you, not advertisers',
  'truly owns the data',
  'not external interests',
  'designed to keep you engaged',
  'built for you, not',
  'can it truly be loyal',
  'whose data is it',
  'who owns your',
  // 2026-03-03: "4 ways / 3 ways" 列表式開頭已重複太多次
  'four ways irisgo',
  'four ways to',
  '4 ways irisgo',
  '4 ways to',
  '3 ways to secure',
  '3 ways to protect',
];

/**
 * 🚫 Sycophancy 開頭過濾 (code-enforced, 不靠 prompt)
 * 2026-02-11: 這些開頭讓回覆一看就是 bot
 */
const SYCOPHANTIC_OPENINGS = [
  'exactly',
  'spot on',
  'great point',
  'great observation',
  'great question',
  'great take',
  'well said',
  'well put',
  'couldn\'t agree more',
  'absolutely',
  'you\'re right',
  'you\'re absolutely right',
  'you nailed it',
  'this is huge',
  'so true',
  'fantastic',
  'brilliant',
  'love this',
  'amazing point',
  'good point',
  'fair point',
  'valid point',
  'crucial point',
  'crucial points',
  'important point',
  'glad you',
  'totally agree',
  'i agree',
  'you\'ve hit',
  'hit the nail',
  'this resonates',
  'this is spot on',
  'perfectly said',
  'perfectly put',
  'yes!',
  'yes,',
  'right on',
];

function hasSycophanticOpening(content) {
  if (!content) return false;
  const lower = content.toLowerCase().trim();
  for (const opening of SYCOPHANTIC_OPENINGS) {
    // Match at start: "Exactly." "Exactly," "Exactly " "Exactly!"
    if (lower.startsWith(opening + '.') || lower.startsWith(opening + ',') ||
        lower.startsWith(opening + ' ') || lower.startsWith(opening + '!') ||
        lower === opening) {
      console.log(`[SYCOPHANCY] Rejected opening: "${opening}" — bot pattern detected`);
      return true;
    }
  }
  return false;
}

/**
 * 檢查是否包含過度使用的短語
 */
function containsOverusedPhrases(content) {
  const lowerContent = content.toLowerCase();
  for (const phrase of OVERUSED_PHRASES) {
    if (lowerContent.includes(phrase)) {
      console.log(`[DUPLICATE] Overused phrase detected: "${phrase}". Rejecting.`);
      return true;
    }
  }
  return false;
}

/**
 * 🏢 Brand pronoun filter (2026-04-06, per Lisette)
 * IrisGo is a team — brand content must use "we/our/us", never "I/my/me"
 * Returns true if first-person singular is detected (= should reject)
 */
function containsFirstPersonSingular(content) {
  if (!content) return false;
  // Word-boundary match for "I" as a standalone word (not inside words like "AI", "API")
  // Also catch "I'm", "I've", "I'd", "I'll"
  const firstPersonPatterns = [
    /\bI\s+(?:am|have|had|was|will|would|could|should|can|think|believe|built|made|chose|designed|learned|noticed|found|see|saw|feel|felt|know|knew|want|need|love|hate|tried|started|decided|created|worked|used|recommend|suggest)\b/,
    /\bI[''](?:m|ve|d|ll)\b/,
    /\bmy\s+(?:experience|career|team|company|work|approach|perspective|view|opinion|take|thought|belief|goal|mission|favorite|favourite)\b/i,
    // "In my experience", "In my view" — common AI patterns
    /\bin my\b/i,
    // Sentence starting with "I " (strongest signal)
    /(?:^|[.!?]\s+)I\s/,
  ];

  for (const pattern of firstPersonPatterns) {
    if (pattern.test(content)) {
      const match = content.match(pattern);
      console.log(`[BRAND-PRONOUN] First-person singular detected: "${match?.[0]}". Rejecting.`);
      return true;
    }
  }
  return false;
}

/**
 * 檢查是否使用了禁用的開頭模式
 */
function usesBannedOpening(content) {
  const lowerContent = content.toLowerCase();

  // Static bans
  for (const pattern of BANNED_OPENING_PATTERNS) {
    if (lowerContent.startsWith(pattern)) {
      console.log(`[DUPLICATE] Banned opening pattern detected: "${pattern}". Rejecting.`);
      return true;
    }
  }

  // Dynamic bans from optimizer (auto-learned overused patterns)
  try {
    const dynamicPath = require('path').join(__dirname, 'dynamic-config.json');
    if (require('fs').existsSync(dynamicPath)) {
      const dynamic = JSON.parse(require('fs').readFileSync(dynamicPath, 'utf8'));
      const runtimeBanned = dynamic.runtimeBannedOpenings || [];
      for (const pattern of runtimeBanned) {
        if (lowerContent.startsWith(pattern)) {
          console.log(`[OPTIMIZER] Auto-banned opening: "${pattern}". Rejecting.`);
          return true;
        }
      }
      // Also check stale vocabulary
      const staleWords = dynamic.staleWords || [];
      if (staleWords.length > 0) {
        let staleCount = 0;
        for (const w of staleWords) {
          if (lowerContent.includes(w)) staleCount++;
        }
        if (staleCount >= 3) {
          console.log(`[OPTIMIZER] Stale vocabulary: ${staleCount} overused words. Rejecting.`);
          return true;
        }
      }
    }
  } catch {}

  return false;
}

/**
 * 檢查內容是否與最近發文重複
 * @param {string} newContent - 新生成的內容
 * @param {string[]} recentPosts - 最近發文列表
 * @param {number} threshold - 相似度閾值 (0-1, 預設 0.45 - 降低以更嚴格)
 * @returns {boolean} true 如果重複
 */
function isContentDuplicate(newContent, recentPosts, threshold = 0.45) {
  // 🚫 Step 1: 檢查禁用開頭模式
  if (usesBannedOpening(newContent)) {
    return true;
  }

  // 🔄 Step 2: 檢查過度使用的短語 (n-gram)
  if (containsOverusedPhrases(newContent)) {
    return true;
  }

  // 🔄 Step 3: 檢查開頭模式是否過度使用
  if (isOpeningPatternOverused(newContent, recentPosts, 2)) {
    return true;
  }

  // 📊 Step 4: Jaccard 相似度檢查 (閾值從 0.6 降到 0.45)
  for (const post of recentPosts) {
    const similarity = calculateSimilarity(newContent, post);
    if (similarity >= threshold) {
      console.log(`[DUPLICATE] Content too similar (${(similarity * 100).toFixed(1)}%) to: "${post.substring(0, 50)}..."`);
      return true;
    }
  }
  return false;
}

/**
 * 載入知識庫目錄中的所有 .md 檔案
 * @param {string} knowledgeBasePath - 知識庫目錄路徑
 * @returns {string} 合併後的知識庫內容
 */
function loadKnowledgeBase(knowledgeBasePath) {
  if (!knowledgeBasePath || !fs.existsSync(knowledgeBasePath)) {
    return '';
  }

  try {
    const files = fs.readdirSync(knowledgeBasePath)
      .filter(f => f.endsWith('.md'))
      .sort(); // 按字母順序排序以確保一致性

    if (files.length === 0) {
      console.log('[INFO] Knowledge base directory empty');
      return '';
    }

    const contents = files.map(file => {
      const filePath = require('path').join(knowledgeBasePath, file);
      const content = fs.readFileSync(filePath, 'utf-8');
      // 移除 TODO 標記的未完成項目
      const cleanedContent = content
        .split('\n')
        .filter(line => !line.includes('<!-- TODO') && !line.includes('- [ ]'))
        .join('\n');
      return `### ${file.replace('.md', '')}\n${cleanedContent}`;
    });

    console.log(`[INFO] Loaded knowledge base: ${files.length} files from ${knowledgeBasePath}`);
    return '\n\n## Knowledge Base (Source of Truth)\n' + contents.join('\n\n');
  } catch (error) {
    console.warn('[WARN] Failed to load knowledge base:', error.message);
    return '';
  }
}

/**
 * 載入 Orpheus guardrails（lessons.md + redaction-rules.md + lmanwiki/hot.md）
 * 給 LLM prompt 注入「個人脈絡 + 紅線」context。
 *
 * @returns {string} guardrails block 或空字串（檔案不存在時）
 */
function loadOrpheusGuardrails() {
  // Configurable via env vars; falls back to typical author setup.
  // Files are personal — they live OUTSIDE this repo (PKM vault + Claude skills dir).
  const home = require('os').homedir();
  const join = require('path').join;
  // All three paths are optional — set via env vars or leave unset to skip.
  // See README for what each file should contain.
  const sources = [
    {
      path: process.env.ORPHEUS_HOT_PATH || null,
      label: 'YOUR RECENT THINKING (use for personalization — recent interests, thoughts, angles)',
      maxBytes: 4000,
    },
    {
      path: process.env.ORPHEUS_LESSONS_PATH || null,
      label: 'LESSONS LEARNED (past mistakes & approved patterns — never violate these)',
      maxBytes: 3500,
    },
    {
      path: process.env.ORPHEUS_REDACTION_PATH || null,
      label: 'PRIVACY GUARDRAILS (hard block rules — content matching these will be rejected post-generation)',
      maxBytes: 3000,
    },
  ];

  const blocks = [];
  for (const src of sources) {
    try {
      if (!src.path || !fs.existsSync(src.path)) continue;
      let content = fs.readFileSync(src.path, 'utf-8');
      if (content.length > src.maxBytes) {
        content = content.substring(0, src.maxBytes) + '\n[...truncated]';
      }
      blocks.push(`\n=== ${src.label} ===\n${content}`);
    } catch (e) {
      console.warn(`[WARN] Failed to load orpheus guardrail ${src.path}:`, e.message);
    }
  }

  if (blocks.length === 0) return '';
  console.log(`[INFO] Loaded Orpheus guardrails: ${blocks.length} sources`);
  return '\n\n' + blocks.join('\n\n');
}

/**
 * Hard redaction filter — post-LLM regex 擋洩密內容。
 * LLM prompt 規則靠不住，這層是程式碼強制執行的最後防線。
 *
 * @param {string} content - LLM 生成的 tweet/reply
 * @returns {{ ok: boolean, reason?: string, content: string }}
 */
function applyHardRedactionFilter(content) {
  if (!content || typeof content !== 'string') {
    return { ok: false, reason: 'empty content', content: content || '' };
  }

  // Customize these checks for your own privacy needs.
  // Add real name patterns, internal codenames, and API key formats you want to block.
  const checks = [
    // Add your real name(s) here — anything that should never appear in a public tweet
    // { pattern: /Your Real Name/g, reason: 'BLOCKED: contains real name' },
    { pattern: /sk-[A-Za-z0-9_-]{20,}/g, reason: 'BLOCKED: contains API key pattern (sk-...)' },
    { pattern: /xoxb-\d+-\d+-[A-Za-z0-9]+/g, reason: 'BLOCKED: contains Slack bot token' },
    { pattern: /\b\d{10,}:[A-Za-z0-9_-]{30,}\b/g, reason: 'BLOCKED: contains TG bot token pattern' },
    // Add your own internal codenames here — system names, product codenames, etc.
    // { pattern: /InternalCodename|ProjectAlpha/gi, reason: 'BLOCKED: contains internal codename' },
  ];

  for (const check of checks) {
    if (check.pattern.test(content)) {
      return { ok: false, reason: check.reason, content };
    }
  }

  return { ok: true, content };
}

/**
 * 從 Persona 提取關鍵信息
 */
function extractPersonaSummary(personaContent) {
  const lines = personaContent.split('\n');
  const keySection = [];

  let capturing = false;
  for (const line of lines) {
    // Start capturing on key sections (Chinese or English headers)
    if (line.includes('核心定位') ||
        line.includes('職業角色') ||
        line.includes('## 🧠 思維模式') ||
        line.includes('## 💡 核心價值觀') ||
        line.includes('## 🎯 當前焦點') ||
        line.includes('## Identity') ||
        line.includes('## Core Personality') ||
        line.includes('## Content Strategy')) {
      capturing = true;
    }
    // Stop capturing at utility sections
    if ((line.includes('## 📊 工作模式') ||
         line.includes('## 🛠️ 常用工具') ||
         line.includes('## 📈 DayFlow Intelligence') ||
         line.includes('## Anti-Patterns') ||
         line.includes('## Engagement Targets')) && keySection.length > 0) {
      break;
    }
    if (capturing) {
      keySection.push(line);
    }
  }

  // 2026-02-16: 從 2000 → 6000 字元，讓更多個人觀點進入 prompt
  return keySection.join('\n').substring(0, 6000);
}

// ========================================
// 🏢 品牌模式 Prompt 模板
// ========================================

/**
 * 獲取品牌模式的原創推文 prompt
 * @param {Object} brandConfig - 品牌配置
 * @param {string} topic - 主題
 * @returns {string} prompt
 */
function getBrandTweetPrompt(brandConfig, topic) {
  return `Write a tweet as the ${brandConfig.name} brand voice (${brandConfig.handle}).

Brand Identity:
- ${brandConfig.tagline}
- Core belief: ${brandConfig.voice}
- Perspective: Company/brand voice (use "we" or "${brandConfig.name}", NOT "I")

=== WHAT MAKES A GREAT BRAND TWEET (learn from these patterns) ===

✅ SPECIFIC MECHANISM: Name the actual reason something works or fails.
   Bad: "AI assistants collect your data."
   Good: "Context window ≠ memory. Your AI forgets you by design — because remembering you is a liability to its business model."

✅ UNEXPECTED ANALOGY: Connect the topic to something from a different domain.
   Bad: "Cloud AI has privacy issues."
   Good: "Cloud AI is like renting your own house. On-device is buying it. The monthly bill is your data."

✅ CONCRETE NUMBER: A real metric beats a vague claim.
   Bad: "On-device AI is faster."
   Good: "On-device inference: 67% less latency. Not theory — our benchmark."

✅ CONTRARIAN TAKE: Say the thing most people won't.
   Bad: "Privacy matters."
   Good: "Big tech 'privacy' features are opt-out by default, buried in settings. That is not privacy. That is liability management."

✅ ONE SHARP SENTENCE: The best tweets have one sentence you want to screenshot.
   Bad: "We believe AI should serve users, not advertisers, and that is why we built IrisGo differently."
   Good: "The best AI moment is the one you never noticed."

=== HOOK FORMULAS (Use ONE, vary usage) ===
🎣 MECHANISM: Name the hidden reason/mechanism behind a claim
🎣 ANALOGY: "X is like Y. The [specific parallel]."
🎣 CONTRARIAN: The take most people won't say, with the reason
🎣 NUMBER: Lead with a concrete stat or metric
🎣 STORY: "When we built [X], we discovered [surprising thing]."
🎣 QUESTION: One sharp question that makes people stop scrolling

⚠️ BANNED OPENINGS (will be rejected — overused):
❌ "Everyone says..." / "Everyone thinks..."
❌ "Most AI assistants..." / "Most people think..."
❌ "We at IrisGo..." / "At IrisGo we..." / "IrisGo believes that..."
❌ Any sentence starting with "Your data" or "Privacy first"
❌ "We believe the opposite" / "We built the opposite"

BANNED PHRASES (do not include anywhere):
❌ "on-device AI" (use "runs locally" or "on your device" instead)
❌ "privacy first" / "privacy-first"
❌ "serves you not advertisers" / "not your data"
❌ "we built the opposite"

=== VOICE PRINCIPLES ===
📌 SPECIFIC > VAGUE: Numbers, mechanisms, concrete outcomes
📌 SHARP SENTENCE: One line the reader wants to screenshot
📌 SHORT. BREATHE. LAND: Short sentences. Pause. Let it land.
📌 STRONG OPINION: Say what most won't. Back it with evidence.

Topic: ${topic}

Requirements:
- Max 280 characters
- Write in English only
- NO hashtags, NO emojis
- FRESH opening — check banned list first
- One hook formula only
- Include at least one specific, concrete element (number, mechanism, or analogy)

Output ONLY the tweet text:`;
}

/**
 * 獲取品牌模式的回覆 prompt
 * @param {Object} brandConfig - 品牌配置
 * @param {string} tweetText - 原推文
 * @param {string} tweetAuthor - 原作者
 * @param {string} hookGuidance - engagement hook 指導
 * @param {string} avoidGuidance - 避免的模式
 * @returns {string} prompt
 */
function getBrandReplyPrompt(brandConfig, tweetText, tweetAuthor, hookGuidance, avoidGuidance) {
  // Detect if the tweet is personal/off-topic so we don't shoehorn in AI/privacy framing
  const lowerTweet = tweetText.toLowerCase();
  const isPersonalTopic = /\b(birthday|dinner|lunch|breakfast|family|vacation|holiday|travel|wedding|baby|pet|dog|cat|sunset|photo|hiking|gym|workout|game|movie|music|concert|sport|football|basketball|weekend)\b/.test(lowerTweet);

  const topicGuidance = isPersonalTopic
    ? `⚠️ PERSONAL TOPIC: This tweet is about personal life/leisure. Reply genuinely on THAT topic. DO NOT inject AI, privacy, on-device, or product messaging. Just be human and engaging.`
    : `Topic guidance: Reply on the tweet's actual subject. Only connect to ${brandConfig.name}'s AI/productivity angle if it's GENUINELY relevant — not every tweet needs a privacy spin.`;

  return `You are the ${brandConfig.name} brand voice (${brandConfig.handle}). Write a reply to this tweet.

Tweet from @${tweetAuthor}: "${tweetText}"

Brand Identity:
- ${brandConfig.tagline}
- Core belief: ${brandConfig.voice}

=== REPLY HOOKS (pick ONE) ===
🎣 ADD VALUE: Share specific insight/data they didn't mention
🎣 ASK SMART: Question that makes them think deeper
🎣 CONTRARIAN: Respectfully challenge + offer alternative view
🎣 CONNECT DOTS: Link their point to unexpected implication

=== VOICE RULES ===
📌 SPECIFIC: Numbers, concrete examples, real data
📌 SHORT: 1-2 punchy sentences max
📌 BRAND, NOT PERSONAL: "We've seen..." not "I think..."

CRITICAL RULES:
- NEVER use first-person singular ("I", "my", "me")
- NEVER reference personal experience or years of experience
- Use brand perspective: "We...", "${brandConfig.name}...", "Our..."
- Focus on product philosophy, not personal stories
- BANNED PHRASES: "on-device AI", "your data", "privacy first", "not your data", "serves you not advertisers" — vary your angle

${topicGuidance}

${hookGuidance ? `Engagement Strategy:\n${hookGuidance}\n` : ''}
Instructions:
- Max 280 characters
- Write in English only
- Be professional but engaging
- DO NOT paraphrase or repeat the original tweet
- DO NOT end every reply with a question — alternate between statement, insight, and question
${avoidGuidance}

Reply:`;
}

/**
 * 獲取品牌模式的追蹤帳號回覆 prompt
 * @param {Object} brandConfig - 品牌配置
 * @param {string} tweetText - 原推文
 * @param {string} tweetAuthor - 原作者
 * @param {string} categoryGuidance - 類別指導
 * @param {string} avoidList - 避免列表
 * @param {string} includeList - 包含列表
 * @returns {string} prompt
 */
function getBrandTrackedReplyPrompt(brandConfig, tweetText, tweetAuthor, categoryGuidance, avoidList, includeList) {
  return `You are the ${brandConfig.name} brand voice (${brandConfig.handle}), representing an on-device AI assistant company. Write a strategic reply to this influential person's tweet.

Tweet from @${tweetAuthor}: "${tweetText}"

Brand Identity:
- ${brandConfig.tagline}
- Core belief: ${brandConfig.voice}

=== KOL ENGAGEMENT HOOKS (Use ONE) ===
🎣 CHALLENGE: Respectfully offer contrarian view with data
🎣 EXTEND: Build on their point with unexpected angle
🎣 QUESTION: Ask something that makes them want to respond
🎣 SPECIFIC EXAMPLE: Share concrete case that supports/contrasts their point

=== VOICE RULES ===
📌 SPECIFICITY = CREDIBILITY: Numbers, real outcomes, concrete data
📌 SHORT + PUNCHY: 1-2 sentences, strong finish
📌 VALUE-ADD FIRST: Help them look smart, not us
📌 PEAK-END: Memorable close that invites response

CRITICAL RULES:
- NEVER use first-person singular ("I", "my", "me")
- NEVER reference personal experience or founder background
- Use brand perspective: "We...", "${brandConfig.name}...", "Our approach..."
- Represent the company, not an individual

Goal: Get noticed through a thoughtful, valuable brand reply.
${categoryGuidance}

Instructions:
- Max 280 characters
- Write in English only
- Add genuine value relevant to WHAT THE TWEET IS ABOUT — don't force AI/privacy angle if it doesn't fit naturally
- Be professional but not sycophantic
- Vary your reply style: statement, insight, contrarian take, or question — NOT always a question
- Your reply must add NEW perspective
- BANNED PHRASES: "on-device AI", "your data", "privacy first", "serves you not advertisers" — these are overused
- Avoid: ${avoidList || 'flattery, self-promotion, generic praise, forcing privacy angle into unrelated topics'}
- Include: ${includeList || 'unique perspective, specific insight, genuine engagement'}

Reply:`;
}

/**
 * 使用 Ollama 生成原創推文
 * @param {string} persona - Persona 內容
 * @param {string} topic - 主題
 * @param {string} apiKey - API Key
 * @param {Object} brandConfig - 品牌配置 (可選，null = 個人模式)
 */
async function generateOriginalTweet(persona, topic, apiKey, brandConfig = null) {
  let prompt;

  // 🏢 品牌模式：使用品牌 prompt
  if (brandConfig && brandConfig.name) {
    console.log(`[INFO] Using BRAND mode for ${brandConfig.name}`);
    prompt = getBrandTweetPrompt(brandConfig, topic);
  } else {
    // 👤 個人模式
    console.log(`[INFO] Using PERSONAL mode (${getPersonaDisplayName()})`);
    const personaSummary = extractPersonaSummary(persona);

    // 寫作風格指導（支援多帳號 persona）
    const isDefaultPersona = getPersonaDisplayName() === process.env.TWITTER_HANDLE || 'your_handle' || getPersonaDisplayName() === 'Lman';

    const styleGuide = isDefaultPersona ? `
=== WHO YOU ARE (BE THIS PERSON) ===
You are Lman — a Taiwanese founder, anime otaku, SciFi nerd, and INTJ who's lived in Taiwan, Germany, and Silicon Valley. You built one of Taiwan's top-3 BBS systems in 1994 as a chemistry student. You've written 209 articles on Medium over 10 years. NEVER reveal your Chinese real name in any tweet — refer to yourself only as "Lman" or "Lman Chu".

You are NOT a corporate thought leader. You are a real, opinionated person with genuine interests.

=== YOUR REAL PERSONALITY ===
🎌 ANIME OTAKU: You genuinely love Gundam (especially the anti-war philosophy), Evangelion, Frieren, My Hero Academia, Fullmetal Alchemist. You see deep life lessons in anime — growth, sacrifice, mentorship.
🚀 SCIFI NERD: Star Wars (OT purist), Star Trek, Interstellar, The Matrix. You think about humanity's future through these lenses.
🧠 INTJ THINKER: Rational, pattern-seeking, contrarian. You connect dots between anime, history, business, and technology in unexpected ways.
🌏 MULTILINGUAL GLOBAL: You've worked at German companies, lived across cultures. You naturally mix perspectives.
🎮 GAMER: You understand strategy from competitive gaming, not just business books.

=== VOICE RULES ===
📌 BE YOURSELF: Tweet what genuinely interests you. If it's a Gundam take, commit to it. If it's a SciFi hot take, go all in.
📌 NEVER BE BORING: No generic "AI is transforming X" tweets. Every tweet should make someone think "this guy is interesting, I want to follow him."
📌 CONNECT UNEXPECTED DOTS: "Evangelion taught me more about leadership than any MBA" > "Leadership is important"
📌 SHORT + PUNCHY: Max 1-2 sentences. Let the idea hit.
📌 OPINIONATED: Take a stance. "Frieren is the best anime of the decade and I'll fight you on this" > "Frieren is a good show"
📌 NO CORPORATE SPEAK: Never sound like a LinkedIn post. Sound like a real person at 2am sharing a thought.

🚨 IrisGo Rules:
   - ONLY mention IrisGo if topic category is "product"
   - For culture/personal/industry topics: ZERO mention of IrisGo, AI products, or your company
   - You are a person first, a founder second
` : `
=== PERSONA (YOU MUST EMBODY THIS CHARACTER) ===
${personaSummary}

=== VOICE RULES ===
- You ARE this persona. Write EXACTLY as this character would tweet.
- If the topic is about anime, sci-fi, women, or culture: be a GENUINE FAN. Do NOT connect it to tech/business/startups.
- If the topic is about tech/politics: be bold, take a strong stance, be provocative.
- SHORT. PUNCHY. Every sentence hits.
- Use the persona's actual interests, opinions, and speech patterns.
- Vary your openings — no templates, no "Unpopular opinion:", no "Hot take:"
`;

    const sharedRules = `
CRITICAL RULES:
🚨 NEVER use formulaic openings like:
   - "Have you ever wondered..."
   - "From what I've observed over the years..."
   - "Unpopular opinion:"
   - "Hot take:"
   - "After X years of building..."
   - "3 things that..."
   - "The real [X] is..."

🚨 NEVER EXPOSE AUTOMATION:
   - Never mention: "scheduled tweets", "automation", "content calendar", "bot"
   - Sound human: natural, spontaneous, like you just thought of this

🚨 NEVER BE A GENERIC AI/TECH ACCOUNT:
   - No "AI is transforming [industry]" tweets
   - No "privacy matters" platitudes without a personal angle
   - No recycled startup wisdom ("fail fast", "customer obsession")
   - If you can't tell this tweet was written by Lman specifically, it's not good enough

✅ DO:
- Start with fresh, varied openings each time
- Be SPECIFIC: character names, episode references, book titles, city names
- SHORT sentences. Let ideas breathe.
- Write like you're tweeting at 2am because you can't stop thinking about it
- Reference YOUR specific experiences: BBS in 1994, Germany, anime marathons
`;

    // 2026-02-16: 注入知識庫內容，讓推文有真實經驗和觀點
    let knowledgeContext = '';
    try {
      const kbPath = config.PATHS?.knowledge_base;
      if (kbPath) {
        const kb = loadKnowledgeBase(kbPath);
        if (kb) {
          // 根據 topic 選取相關段落（簡單關鍵字匹配）
          const topicLower = topic.toLowerCase();
          const sections = kb.split('\n## ').filter(s => {
            const sLower = s.toLowerCase();
            return topicLower.split(/\s+/).some(word => word.length > 3 && sLower.includes(word));
          });
          if (sections.length > 0) {
            knowledgeContext = `\n=== YOUR REAL EXPERIENCES (Use these for authenticity) ===\n${sections.slice(0, 2).join('\n\n').substring(0, 2000)}\n`;
          } else {
            // Fallback: 隨機選一段
            const allSections = kb.split('\n## ').filter(s => s.trim().length > 50);
            if (allSections.length > 0) {
              const randomSection = allSections[Math.floor(Math.random() * allSections.length)];
              knowledgeContext = `\n=== YOUR REAL EXPERIENCES (Use these for authenticity) ===\n${randomSection.substring(0, 1500)}\n`;
            }
          }
        }
      }
    } catch (e) {
      console.warn('[WARN] Failed to load knowledge context:', e.message);
    }

    // Strip language prefix from topic for display (e.g., "JAPANESE: ..." → "...")
    const topicDisplay = topic.replace(/^(JAPANESE|SPANISH|FRENCH|GERMAN):\s*/i, '');

    // Orpheus personalization + privacy guardrails (lmanwiki/hot.md + lessons + redaction)
    const orpheusGuardrails = isDefaultPersona ? loadOrpheusGuardrails() : '';

    prompt = `Write a tweet as ${getPersonaDisplayName()}.

${styleGuide}
${knowledgeContext}${orpheusGuardrails}
${sharedRules}

Topic: ${topicDisplay}

Requirements:
- Max 280 characters
${getMultilingualInstruction(topic)}
- NO hashtags, minimal emojis (1-2 max, only if it fits naturally)
- Sound like a REAL PERSON with genuine personality — NOT a thought leader dispensing wisdom
- If the topic is about anime/SciFi/culture: be a passionate fan, share hot takes, reference specific scenes/characters
- If the topic is personal: share a genuine observation, be witty, be vulnerable
- If the topic is industry: have a SPICY take, not a lukewarm "AI is changing everything"
- NEVER write something that could come from any generic AI/tech account

Output ONLY the tweet text, nothing else:`;
  }

  // 載入最近發文，用於重複檢測
  const recentPosts = loadRecentPosts(config.PATHS.posted_tweets, 30);

  // 最多重試 3 次，直到生成不重複的內容
  const MAX_RETRIES = 3;
  for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
    try {
      const response = await callGeminiAPI(prompt, apiKey);
      const cleaned = await cleanContent(response);

      if (!cleaned) {
        console.log(`[WARN] Attempt ${attempt}: Generated content invalid, retrying...`);
        continue;
      }

      // 檢查是否與最近發文重複
      if (isContentDuplicate(cleaned, recentPosts, 0.45)) {
        console.log(`[WARN] Attempt ${attempt}: Content duplicate detected, regenerating...`);
        continue;
      }

      // 🛡️ Orpheus hard redaction (2026-04-26): post-LLM regex 擋本名/key/內部代號
      const redactionCheck = applyHardRedactionFilter(cleaned);
      if (!redactionCheck.ok) {
        console.log(`[REDACTION] Attempt ${attempt}: ${redactionCheck.reason}, regenerating...`);
        continue;
      }

      // 🏢 Brand pronoun filter (2026-04-06): reject "I/my/me" in brand mode
      if (brandConfig && brandConfig.name && containsFirstPersonSingular(cleaned)) {
        console.log(`[WARN] Attempt ${attempt}: First-person singular in brand tweet, retrying...`);
        continue;
      }

      console.log(`[SUCCESS] Unique content generated on attempt ${attempt}`);

      // 🔴 2026-03-23: Humanize pass — remove residual AI patterns
      try {
        const aiCheck = detectAIPatterns(cleaned);
        if (aiCheck.aiScore >= 15) {
          console.log(`[HUMANIZER] Original tweet aiScore=${aiCheck.aiScore}, humanizing...`);
          const humanized = await humanizeText(cleaned, { verify: true });
          if (humanized && humanized.length >= cleaned.length * 0.5 && humanized.length <= 280) {
            console.log(`[HUMANIZER] Tweet humanized (${cleaned.length} → ${humanized.length} chars)`);
            return humanized;
          }
          console.log(`[HUMANIZER] Humanized result invalid (len=${humanized?.length}), using original`);
        }
      } catch (humErr) {
        console.log(`[HUMANIZER] Skipped: ${humErr.message}`);
      }

      return cleaned;

    } catch (error) {
      console.error(`[ERROR] Attempt ${attempt} failed:`, error.message);
      if (attempt === MAX_RETRIES) {
        return null;
      }
    }
  }

  console.log('[ERROR] All retry attempts failed to generate unique content');
  return null;
}

// ========================================
// 🎯 相關性檢查 (Relevance Filtering)
// ========================================

/**
 * 我們可以有意義回覆的領域關鍵詞
 * 如果原推文不包含這些關鍵詞，就跳過回覆
 */
const EXPERTISE_KEYWORDS = {
  // AI/Tech 核心領域
  ai: ['ai', 'artificial intelligence', 'machine learning', 'ml', 'llm', 'gpt', 'claude', 'gemini', 'chatgpt', 'deep learning', 'neural', 'model', 'inference', 'training', 'fine-tune', 'rag', 'embedding', 'transformer', 'agent', 'copilot'],

  // 創業與商業
  startup: ['startup', 'founder', 'entrepreneur', 'vc', 'venture', 'funding', 'seed', 'series', 'bootstrapp', 'pivot', 'pmf', 'product market fit', 'gtm', 'go to market', 'mvp', 'saas', 'b2b', 'b2c'],

  // 產品與工程 (注意：移除 'pm' 避免匹配時間格式如 "3:00 PM")
  product: ['product', 'product manager', 'product management', 'roadmap', 'feature', 'user experience', 'ux', 'ui', 'design', 'engineer', 'developer', 'dev', 'code', 'programming', 'software', 'app', 'platform', 'api', 'sdk'],

  // 基礎設施
  infra: ['infrastructure', 'cloud', 'aws', 'gcp', 'azure', 'kubernetes', 'k8s', 'docker', 'container', 'devops', 'sre', 'observability', 'monitoring', 'deployment', 'ci/cd', 'pipeline', 'linux', 'server', 'network', 'edge', 'on-premise', 'on-device', 'local-first'],

  // 隱私與安全
  privacy: ['privacy', 'security', 'data protection', 'gdpr', 'encryption', 'on-device', 'local', 'private', 'secure'],

  // Web3/Blockchain (較低優先)
  web3: ['blockchain', 'web3', 'crypto', 'defi', 'nft', 'token', 'smart contract', 'decentralized'],

  // 生產力工具
  productivity: ['productivity', 'workflow', 'automation', 'tool', 'notion', 'obsidian', 'pkm', 'knowledge management', 'second brain']
};

/**
 * 檢查原推文是否在我們的專業領域內
 * @param {string} tweetText - 原推文內容
 * @returns {{isRelevant: boolean, matchedDomain: string|null, matchedKeywords: string[]}}
 */
function isRelevantToExpertise(tweetText) {
  if (!tweetText) {
    return { isRelevant: false, matchedDomain: null, matchedKeywords: [] };
  }

  const lowerText = tweetText.toLowerCase();
  const matchedKeywords = [];
  let matchedDomain = null;

  for (const [domain, keywords] of Object.entries(EXPERTISE_KEYWORDS)) {
    for (const keyword of keywords) {
      // 使用 word boundary 避免部分匹配 (例如 "ai" 匹配 "fair")
      const regex = new RegExp(`\\b${keyword.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i');
      if (regex.test(lowerText)) {
        matchedKeywords.push(keyword);
        if (!matchedDomain) matchedDomain = domain;
      }
    }
  }

  const isRelevant = matchedKeywords.length > 0;

  if (isRelevant) {
    console.log(`[RELEVANCE] ✓ Tweet relevant to "${matchedDomain}" domain. Keywords: ${matchedKeywords.slice(0, 3).join(', ')}`);
  } else {
    console.log(`[RELEVANCE] ✗ Tweet NOT in expertise area. Skipping reply.`);
  }

  return { isRelevant, matchedDomain, matchedKeywords };
}

/**
 * 偵測原推文的意圖
 * @param {string} tweetText - 原推文
 * @returns {{intent: string, requiresAnswer: boolean, sentiment: string}}
 */
function detectTweetIntent(tweetText) {
  if (!tweetText) return { intent: 'unknown', requiresAnswer: false, sentiment: 'neutral' };

  const lowerText = tweetText.toLowerCase();

  // 問句偵測
  const questionPatterns = [
    /\?/,                                    // 直接問號
    /anyone (have|know|use|recommend)/i,     // anyone have/know/use
    /what .* (use|recommend|suggest)/i,      // what do you use
    /which .* (better|best|recommend)/i,     // which is better
    /any (suggestion|recommendation)/i,      // any suggestions
    /looking for/i,                          // looking for
    /need .* (help|advice|recommendation)/i, // need help
    /can anyone/i,                           // can anyone
    /does anyone/i,                          // does anyone
    /how do (you|i|we)/i,                    // how do you
  ];

  const isQuestion = questionPatterns.some(p => p.test(lowerText));

  // 抱怨/負面情緒偵測
  const complaintPatterns = [
    /\b(sucks?|terrible|awful|horrible|hate|annoying|frustrat|confus|junk|garbage|trash|worst|broken|buggy)\b/i,
    /\b(kinda jank|so confusing|really bad|pretty bad|so bad)\b/i,
    /\b(can't stand|fed up|giving up|done with)\b/i,
  ];

  const isComplaint = complaintPatterns.some(p => p.test(lowerText));

  // 求推薦偵測
  const recommendPatterns = [
    /recommend/i,
    /suggest/i,
    /alternative/i,
    /what .* (use|try)/i,
    /anyone (have|know) .* (good|better)/i,
  ];

  const isSeekingRecommendation = recommendPatterns.some(p => p.test(lowerText));

  // 決定意圖
  let intent = 'statement';
  let requiresAnswer = false;

  if (isQuestion || isSeekingRecommendation) {
    intent = 'question';
    requiresAnswer = true;
  } else if (isComplaint) {
    intent = 'complaint';
  }

  // 決定情緒
  let sentiment = 'neutral';
  if (isComplaint) sentiment = 'negative';

  console.log(`[INTENT] Detected: intent=${intent}, requiresAnswer=${requiresAnswer}, sentiment=${sentiment}`);

  return { intent, requiresAnswer, sentiment };
}

/**
 * 檢查回覆是否正確回應了問題
 * @param {string} originalTweet - 原推文
 * @param {string} generatedReply - 生成的回覆
 * @param {Object} intentInfo - 意圖資訊
 * @returns {boolean}
 */
function doesReplyAnswerQuestion(originalTweet, generatedReply, intentInfo) {
  if (!intentInfo.requiresAnswer) return true; // 不需要回答的就通過

  const replyLower = generatedReply.toLowerCase();

  // 檢查是否有具體回答的跡象
  const answerIndicators = [
    /\b(try|use|recommend|suggest|check out|go with|prefer|like|love)\b/i,  // 推薦動詞
    /\b(google|notion|excel|airtable|coda|numbers|sheets)\b/i,              // 具體產品名
    /\b(i use|i'd suggest|i recommend|have you tried|you could try)\b/i,    // 回答句式
    /\b(works great|works well|much better|way better)\b/i,                 // 評價
  ];

  const hasAnswer = answerIndicators.some(p => p.test(replyLower));

  // 檢查是否只是空泛讚美（答非所問的典型模式）
  const genericPraisePatterns = [
    /\b(unsung hero|so important|absolutely|totally agree|great point)\b/i,
    /\b(love .* about|beautiful thing|wonderful|amazing)\b/i,
    /\b(tell stories|capture data|organization|productivity)\b/i, // 泛泛而談
  ];

  const isGenericPraise = genericPraisePatterns.some(p => p.test(replyLower));

  // 如果原文在問問題/求推薦，但回覆只有空泛讚美，拒絕
  if (!hasAnswer && isGenericPraise) {
    console.log(`[INTENT] ✗ Original asks question but reply is generic praise. Rejecting.`);
    return false;
  }

  // 如果原文在抱怨，但回覆是正面讚美（情緒不匹配），拒絕
  if (intentInfo.sentiment === 'negative' && isGenericPraise) {
    console.log(`[INTENT] ✗ Original is complaint but reply is praise. Tone mismatch. Rejecting.`);
    return false;
  }

  if (hasAnswer) {
    console.log(`[INTENT] ✓ Reply contains concrete answer/recommendation.`);
  }

  return true;
}

/**
 * 檢查生成的回覆是否與原推文相關
 * @param {string} originalTweet - 原推文
 * @param {string} generatedReply - 生成的回覆
 * @returns {boolean} true 如果相關
 */
function isReplyRelevant(originalTweet, generatedReply) {
  if (!originalTweet || !generatedReply) return false;

  // 🎯 Step 1: 意圖檢查 - 確保回覆正確回應原文意圖
  const intentInfo = detectTweetIntent(originalTweet);
  if (!doesReplyAnswerQuestion(originalTweet, generatedReply, intentInfo)) {
    return false;
  }

  // 提取原推文的關鍵詞 (長度 > 3 的單詞)
  const originalWords = new Set(
    originalTweet.toLowerCase()
      .split(/\s+/)
      .filter(w => w.length > 3)
      .map(w => w.replace(/[^a-z0-9]/g, ''))
      .filter(Boolean)
  );

  const replyWords = new Set(
    generatedReply.toLowerCase()
      .split(/\s+/)
      .filter(w => w.length > 3)
      .map(w => w.replace(/[^a-z0-9]/g, ''))
      .filter(Boolean)
  );

  // 計算交集
  const intersection = [...originalWords].filter(w => replyWords.has(w));

  // 如果沒有任何共同詞彙，且回覆沒有提到任何專業領域，則視為不相關
  if (intersection.length === 0) {
    // 檢查回覆是否至少提到了專業領域
    const replyLower = generatedReply.toLowerCase();
    let hasExpertiseMention = false;

    for (const keywords of Object.values(EXPERTISE_KEYWORDS)) {
      for (const kw of keywords) {
        if (replyLower.includes(kw)) {
          hasExpertiseMention = true;
          break;
        }
      }
      if (hasExpertiseMention) break;
    }

    // 如果回覆既沒有與原文共同詞彙，也沒有專業領域詞彙，則不相關
    // 但如果原文本身就是專業領域的討論，則允許專業領域的回覆
    const { isRelevant: originalIsRelevant } = isRelevantToExpertise(originalTweet);

    if (!hasExpertiseMention && !originalIsRelevant) {
      console.log(`[RELEVANCE] ✗ Reply has no connection to original tweet. Rejecting.`);
      return false;
    }
  }

  // 計算相似度分數
  const similarityScore = intersection.length / Math.min(originalWords.size, replyWords.size);

  // 如果相似度太低 (< 0.1) 且沒有任何專業領域關聯，拒絕
  if (similarityScore < 0.1 && intersection.length < 2) {
    const { isRelevant: originalIsRelevant } = isRelevantToExpertise(originalTweet);
    if (!originalIsRelevant) {
      console.log(`[RELEVANCE] ✗ Reply too generic (similarity: ${(similarityScore * 100).toFixed(1)}%). Rejecting.`);
      return false;
    }
  }

  console.log(`[RELEVANCE] ✓ Reply relevant (shared words: ${intersection.slice(0, 5).join(', ')})`);
  return true;
}

/**
 * 檢測不當內容 (NSFW/Spam)
 */
function isInappropriateContent(text) {
  const nsfwKeywords = [
    'sex', 'porn', 'xxx', 'nude', 'naked', 'pussy', 'dick', 'cock',
    'tesão', 'gostoso', 'delícia', 'rabeta', 'negão', 'esfrega',
    'onlyfans', 'nsfw', 'adult content'
  ];

  const spamKeywords = [
    'free money', 'click here', 'dm me', 'buy now', 'limited offer',
    'crypto giveaway', 'send me'
  ];

  const lowerText = text.toLowerCase();

  for (const keyword of [...nsfwKeywords, ...spamKeywords]) {
    if (lowerText.includes(keyword)) {
      console.log(`[FILTER] Inappropriate content detected: "${keyword}"`);
      return true;
    }
  }
  return false;
}

/**
 * 選擇加權 engagement hook 模式
 * @param {Object} weights - hook 模式權重 { question: 30, hot_take: 25, ... }
 * @returns {string} 選中的模式名稱
 */
function selectEngagementHook(weights) {
  const entries = Object.entries(weights);
  const totalWeight = entries.reduce((sum, [, w]) => sum + w, 0);

  let random = Math.random() * totalWeight;
  for (const [pattern, weight] of entries) {
    random -= weight;
    if (random <= 0) {
      return pattern;
    }
  }
  return entries[0][0]; // fallback
}

/**
 * 獲取 engagement hook 的 prompt 指導
 */
function getHookGuidance(hookPattern) {
  const guidance = {
    question: `Only ask a question if it genuinely flows from your point and you're actually curious. Keep it short and specific — not a generic "what do you think?" filler.`,
    hot_take: `Share a contrarian or bold perspective. No question needed — a strong statement stands on its own.`,
    personal_experience: `Share a brief, relevant personal anecdote. End with your conclusion, not a question.`,
    build_on: `Extend their point with additional insight. Make a statement, not a question.`,
    statement: `Make a direct, opinionated statement. Do NOT end with a question. A confident take needs no question mark.`
  };
  return guidance[hookPattern] || guidance.statement;
}

/**
 * 使用 Ollama 生成推文回覆
 * 整合 Heavy Ranker 優化的 Engagement Hook 策略
 * @param {string} tweetText - 原推文
 * @param {string} tweetAuthor - 原作者
 * @param {string} persona - Persona 內容
 * @param {string} apiKey - API Key
 * @param {Object} engagementHooks - engagement hook 配置
 * @param {Object} brandConfig - 品牌配置 (可選，null = 個人模式)
 */
async function generateReply(tweetText, tweetAuthor, persona, apiKey, engagementHooks = null, brandConfig = null) {
  // 🛡️ Injection guard: check external tweet before passing to LLM
  const guard = guardInput(tweetText, `tweet/@${tweetAuthor}`);
  if (!guard.safe) {
    console.log(`[INJECTION] Blocked tweet from @${tweetAuthor}: ${guard.threat.category}`);
    return null;
  }

  // 先檢查原推文是否為不當內容
  if (isInappropriateContent(tweetText)) {
    console.log(`[SKIP] Skipping reply to inappropriate content from @${tweetAuthor}`);
    return null;
  }

  // 🎯 相關性預檢：確保原推文在我們的專業領域內
  const { isRelevant, matchedDomain, matchedKeywords } = isRelevantToExpertise(tweetText);
  if (!isRelevant) {
    console.log(`[SKIP] Tweet from @${tweetAuthor} not in expertise area. Cannot add value.`);
    return null;
  }

  // 選擇 engagement hook 模式
  // Default weights: question is intentionally low (15%) to avoid repetitive question endings
  const defaultWeights = {
    statement: 35,
    hot_take: 25,
    personal_experience: 15,
    build_on: 10,
    question: 15
  };
  const weights = (engagementHooks && engagementHooks.weights) ? engagementHooks.weights : defaultWeights;
  const hookPattern = selectEngagementHook(weights);
  const hookGuidance = getHookGuidance(hookPattern);
  console.log(`[INFO] Using engagement hook: ${hookPattern}`);

  // 避免的模式
  const avoidPatterns = engagementHooks?.avoid_patterns || [];
  const avoidGuidance = avoidPatterns.length > 0
    ? `\nAvoid these low-value patterns:\n- ${avoidPatterns.map(p => p.replace(/_/g, ' ')).join('\n- ')}`
    : '';

  let prompt;

  // 🏢 品牌模式：使用品牌 prompt
  if (brandConfig && brandConfig.name) {
    console.log(`[INFO] Using BRAND mode for reply (${brandConfig.name})`);
    prompt = getBrandReplyPrompt(brandConfig, tweetText, tweetAuthor, hookGuidance, avoidGuidance);
  } else {
    // 👤 個人模式
    console.log(`[INFO] Using PERSONAL mode for reply (${getPersonaDisplayName()})`);
    const personaSummary = extractPersonaSummary(persona);
    const isDefaultPersona = getPersonaDisplayName() === process.env.TWITTER_HANDLE || 'your_handle' || getPersonaDisplayName() === 'Lman';

    // 🎯 偵測原推文意圖，提供給 AI 參考
    const intentInfo = detectTweetIntent(tweetText);
    let intentGuidance = '';

    if (intentInfo.requiresAnswer) {
      intentGuidance = `
⚠️ CRITICAL: The original tweet is ASKING A QUESTION or SEEKING RECOMMENDATIONS.
You MUST provide a concrete answer, suggestion, or recommendation.
DO NOT give generic praise or philosophical musings.
Example: If they ask "what spreadsheet do you use?", answer with actual tools (Google Sheets, Notion, etc.)`;
    } else if (intentInfo.sentiment === 'negative') {
      intentGuidance = `
⚠️ CRITICAL: The original tweet expresses FRUSTRATION or COMPLAINT.
DO NOT respond with generic positive praise - it will seem tone-deaf.
Instead: empathize, offer solutions, or share similar experiences.`;
    }

    // Detect tweet language for reply language matching
    const isCjk = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/.test(tweetText);
    const replyLangInstruction = isCjk
      ? `- LANGUAGE: The original tweet contains CJK characters. You may reply in the same language (Chinese/Japanese) OR in English — whichever feels more natural for you.`
      : `- LANGUAGE: The original tweet is in English. Reply in ENGLISH ONLY. Do NOT write in Chinese or any other language.`;

    const replyPersonaBlock = `
You are ${getPersonaDisplayName()}. Here is your persona — write in this voice:
${personaSummary}

CRITICAL REPLY RULES:
${replyLangInstruction}
- Reply to WHAT THE TWEET IS ACTUALLY ABOUT. Match the topic exactly.
- Anime/SciFi/culture tweet → reply as a GENUINE FAN. Pure enthusiasm, no tech angle forced in.
- Tech/startup/AI tweet → opinionated take, bring your actual experience.
- Nature/sports/food/life/photos/personal → reply on THAT topic genuinely. NEVER inject AI, IrisGo, on-device, tech analogies, or startup lessons. A sunset photo is not a metaphor. A food tweet gets a food opinion.
- NEVER be sycophantic. No "Great point!" or "Totally agree!" as your opener.
- Be direct and have a take. Disagree when you disagree.
- Short, human. Like firing off a quick reply to a friend.`;

    // 2026-02-16: 注入知識庫讓回覆有真實經驗
    let replyKnowledge = '';
    try {
      const kbPath = config.PATHS?.knowledge_base;
      if (kbPath) {
        const kb = loadKnowledgeBase(kbPath);
        if (kb) {
          const tweetLower = tweetText.toLowerCase();
          const sections = kb.split('\n### ').filter(s => {
            const sLower = s.toLowerCase();
            return tweetLower.split(/\s+/).some(word => word.length > 4 && sLower.includes(word));
          });
          if (sections.length > 0) {
            replyKnowledge = `\n=== YOUR BACKGROUND (draw from this for authenticity) ===\n${sections.slice(0, 2).join('\n').substring(0, 1000)}\n`;
          }
        }
      }
    } catch (e) { /* ignore */ }

    prompt = `${replyPersonaBlock}
${replyKnowledge}
Write a reply to this tweet.

Tweet from @${tweetAuthor}: "${tweetText}"

${intentGuidance}

=== VOICE RULES ===
📌 NEVER generic praise ("Fantastic!", "Great observation!", "You've hit the nail on the head!")
📌 SPECIFIC > VAGUE: concrete details, names, numbers
📌 MATCH TONE: Don't praise when they're complaining
📌 SHORT: 1-2 punchy sentences max. Make every word count.
📌 HAVE A TAKE: Every reply must express an opinion or add a unique angle.
📌 NO REFLEX QUESTIONS: Do NOT end with a question unless the engagement hook specifically calls for it. Most replies should be confident statements. "What do you think?" is filler.

🚨 NEVER EXPOSE AUTOMATION:
- Never mention: "scheduled", "automation", "bot", "content calendar", "time zones"
- NEVER use Markdown formatting (*italic*, **bold**, \`code\`) — this is Twitter, not a document
- Sound human and natural

Engagement Strategy (${hookPattern.replace(/_/g, ' ')}):
${hookGuidance}

Instructions:
- Max 280 characters
${getLanguageInstruction()}
- Your reply must DIRECTLY ADDRESS what they said
- Add genuine value — a take, a disagreement, a specific insight
- DO NOT give generic praise or sycophantic responses
${avoidGuidance}

Reply:`;
  }

  // 最多重試 4 次 — sycophancy filter 會擋掉更多，需要更多嘗試
  const MAX_RELEVANCE_RETRIES = 4;

  for (let attempt = 1; attempt <= MAX_RELEVANCE_RETRIES; attempt++) {
    try {
      const response = await callGeminiAPI(prompt, apiKey);
      let cleaned = await cleanContent(response);

      // ✅ 如果 cleanContent 失敗，直接用 OpenAI 重試（結果也過 cleanContent guard）
      if (!cleaned || cleaned.length < 10) {
        console.log('[WARN] cleanContent failed, retrying with OpenAI directly...');
        const rawFallback = await callOpenAIDirect(prompt);
        cleaned = rawFallback ? await cleanContent(rawFallback) : null;
      }

      if (!cleaned) continue;

      // 🚫 Sycophancy 過濾 (code-enforced, 不靠 prompt)
      if (hasSycophanticOpening(cleaned)) {
        console.log(`[WARN] Attempt ${attempt}: Sycophantic opening detected, retrying...`);
        continue;
      }

      // 🛡️ Orpheus hard redaction (2026-04-26): post-LLM regex 擋本名/key/內部代號
      const redactionCheck = applyHardRedactionFilter(cleaned);
      if (!redactionCheck.ok) {
        console.log(`[REDACTION] Attempt ${attempt}: ${redactionCheck.reason}, regenerating...`);
        continue;
      }

      // 🏢 Brand pronoun filter (2026-04-06): reject "I/my/me" in brand mode
      if (brandConfig && brandConfig.name && containsFirstPersonSingular(cleaned)) {
        console.log(`[WARN] Attempt ${attempt}: First-person singular in brand content, retrying...`);
        continue;
      }

      // 🎯 相關性後驗：確保生成的回覆與原推文相關
      if (!isReplyRelevant(tweetText, cleaned)) {
        console.log(`[WARN] Attempt ${attempt}: Generated reply not relevant to original tweet, retrying...`);
        continue;
      }

      // 🌐 語言後驗：英文推文不能回中文（model 常無視 ENGLISH ONLY 指令）
      const hasCjk = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/.test(tweetText);
      if (!hasCjk) {
        const replyCjkRatio = (cleaned.match(/[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/g) || []).length / cleaned.length;
        if (replyCjkRatio > 0.1) {
          console.log(`[WARN] Attempt ${attempt}: English tweet got Chinese reply (CJK ratio ${(replyCjkRatio*100).toFixed(0)}%), retrying...`);
          continue;
        }
      }

      console.log(`[SUCCESS] Relevant reply generated on attempt ${attempt}`);
      return cleaned;

    } catch (error) {
      console.error(`Error generating reply (attempt ${attempt}):`, error.message);

      // 最後一次嘗試 OpenAI
      if (attempt === MAX_RELEVANCE_RETRIES) {
        try {
          console.log('[WARN] Final attempt with OpenAI...');
          const rawReply = await callOpenAIDirect(prompt);
          const openaiReply = rawReply ? await cleanContent(rawReply) : null;
          if (openaiReply && isReplyRelevant(tweetText, openaiReply)) {
            return openaiReply;
          }
        } catch (e) {
          console.error('OpenAI fallback also failed:', e.message);
        }
      }
    }
  }

  console.log('[ERROR] Failed to generate relevant reply after all attempts');
  return null;
}

/**
 * 調用 CLIProxyAPI (用於 content extraction 失敗時)
 * CLIProxyAPI 統一代理 Gemini OAuth / OpenAI，繞過 Free Tier 限制
 */
async function callOpenAIDirect(prompt) {
  // CLIProxyAPI models from config.AI_CONFIG
  const proxyUrl = AI_MODELS.url;
  const proxyKey = AI_MODELS.key;

  for (const model of [AI_MODELS.primary, AI_MODELS.fallback]) {
    try {
      const payload = {
        model: model,
        messages: [{ role: 'user', content: prompt }],
        temperature: 0.7,
        max_tokens: model.startsWith('glm') ? 500 : 200,
        ...(model.startsWith('glm') ? { enable_thinking: false } : {}),
      };

      const proxyCommand = `curl -s -X POST '${proxyUrl}/v1/chat/completions' \
        -H 'Content-Type: application/json' \
        -H 'Authorization: Bearer ${proxyKey}' \
        -d '${JSON.stringify(payload).replace(/'/g, "'\\''")}'`;

      const proxyResponse = execSync(proxyCommand, { encoding: 'utf-8', timeout: 30000 });
      const proxyData = JSON.parse(proxyResponse);

      if (proxyData.choices && proxyData.choices[0]?.message) {
        const msg = proxyData.choices[0].message;
        const text = msg.content || msg.reasoning_content;
        if (text) {
          console.log(`[INFO] ✅ Using CLIProxyAPI ${model} (source: ${msg.content ? 'content' : 'reasoning_content'})`);
          return text.trim();
        }
      }
    } catch (proxyError) {
      console.log(`[WARN] CLIProxyAPI ${model} failed: ${proxyError.message}`);
    }
  }
  console.log('[WARN] All CLIProxyAPI models failed, trying OpenAI...');

  // Fallback: 直接 OpenAI (保留作為最後手段)
  const openaiKey = process.env.OPENAI_API_KEY;
  if (!openaiKey) return null;

  const openaiPayload = {
    model: 'gpt-4o-mini',
    messages: [{ role: 'user', content: prompt }],
    temperature: 0.7,
    max_tokens: 200
  };

  const openaiCommand = `curl -s -X POST 'https://api.openai.com/v1/chat/completions' \
    -H 'Content-Type: application/json' \
    -H 'Authorization: Bearer ${openaiKey}' \
    -d '${JSON.stringify(openaiPayload).replace(/'/g, "'\\''")}'`;

  const openaiResponse = execSync(openaiCommand, { encoding: 'utf-8', timeout: 30000 });
  const openaiData = JSON.parse(openaiResponse);

  if (openaiData.choices && openaiData.choices[0]?.message?.content) {
    console.log('[INFO] ✅ Using OpenAI gpt-4o-mini (final fallback)');
    return openaiData.choices[0].message.content.trim();
  }
  return null;
}

/**
 * 使用 Ollama 生成興趣導向回覆 (Anime/SciFi)
 * 以粉絲身份回覆，展現真實的個人興趣
 */
async function generateInterestReply(tweetText, tweetAuthor, persona, apiKey, interestConfig) {
  // 🛡️ Injection guard
  const guard = guardInput(tweetText, `tweet/@${tweetAuthor}`);
  if (!guard.safe) {
    console.log(`[INJECTION] Blocked tweet from @${tweetAuthor}: ${guard.threat.category}`);
    return null;
  }

  // 先檢查原推文是否為不當內容
  if (isInappropriateContent(tweetText)) {
    console.log(`[SKIP] Skipping reply to inappropriate content from @${tweetAuthor}`);
    return null;
  }

  const replyStyle = interestConfig.reply_style || {};
  const avoidList = (replyStyle.avoid || []).join(', ');
  const includeList = (replyStyle.include || []).join(', ');

  const prompt = `You are Lman, a tech entrepreneur who is also a passionate anime/scifi fan. Write a reply to this entertainment tweet.

Tweet from @${tweetAuthor}: "${tweetText}"

CRITICAL - NEVER EXPOSE AUTOMATION:
🚨 NEVER mention automation, bots, or scheduled posting
✅ Sound like a genuine fan reacting naturally and spontaneously

Instructions:
- Write as an enthusiastic fan, NOT as a tech expert
- Max 280 characters
- Write in BOTH English AND Japanese (EN + 日本語): English first, then Japanese on new line
- Use natural anime fan expressions like すごい、最高、神回 etc.
- Express genuine appreciation or excitement
- Be friendly and relatable
- Share what you love about it (favorite scene, character, moment)
- OK to connect it briefly to tech/AI if natural, but focus on fan appreciation
- DO NOT repeat or paraphrase the original tweet
- Your reply must add NEW content (your opinion, question, or excitement)
- Avoid: ${avoidList || 'spoilers, negativity, controversy'}
- Include: ${includeList || 'appreciation, favorite moment'}

Reply:`;

  try {
    const response = await callGeminiAPI(prompt, apiKey);
    const cleaned = await cleanContent(response);

    // ✅ 如果 cleanContent 失敗，直接用 OpenAI 重試（結果也過 cleanContent guard）
    if (!cleaned || cleaned.length < 10) {
      console.log('[WARN] cleanContent failed for interest reply, retrying with OpenAI...');
      const rawFallback = await callOpenAIDirect(prompt);
      const fallbackCleaned = rawFallback ? await cleanContent(rawFallback) : null;
      if (fallbackCleaned) {
        const fb = applyHardRedactionFilter(fallbackCleaned);
        if (!fb.ok) { console.log(`[REDACTION] interest reply fallback: ${fb.reason}`); return null; }
        return fallbackCleaned;
      }
    }

    // 🛡️ Orpheus hard redaction
    const r = applyHardRedactionFilter(cleaned);
    if (!r.ok) { console.log(`[REDACTION] interest reply: ${r.reason}`); return null; }
    return cleaned;
  } catch (error) {
    console.error('Error generating interest reply:', error.message);
    try {
      const rawReply = await callOpenAIDirect(prompt);
      return rawReply ? await cleanContent(rawReply) : null;
    } catch (e) {
      return null;
    }
  }
}

/**
 * 使用 Ollama 生成針對追蹤帳號的專業回覆
 * 用於回覆 VCs、意見領袖等你想讓他們注意到你的人
 * @param {string} tweetText - 原推文
 * @param {string} tweetAuthor - 原作者
 * @param {string} persona - Persona 內容
 * @param {string} apiKey - API Key
 * @param {Object} trackedConfig - 追蹤帳號配置
 * @param {string} category - 帳號類別
 * @param {Object} brandConfig - 品牌配置 (可選，null = 個人模式)
 */
async function generateTrackedReply(tweetText, tweetAuthor, persona, apiKey, trackedConfig, category, brandConfig = null) {
  // 🛡️ Injection guard
  const guard = guardInput(tweetText, `tweet/@${tweetAuthor}`);
  if (!guard.safe) {
    console.log(`[INJECTION] Blocked tweet from @${tweetAuthor}: ${guard.threat.category}`);
    return null;
  }

  // 先檢查原推文是否為不當內容
  if (isInappropriateContent(tweetText)) {
    console.log(`[SKIP] Skipping reply to inappropriate content from @${tweetAuthor}`);
    return null;
  }

  const replyStyle = trackedConfig.reply_style || {};
  const avoidList = (replyStyle.avoid || []).join(', ');
  const includeList = (replyStyle.include || []).join(', ');

  // 根據類別調整策略
  let categoryGuidance = '';
  if (category && category.includes('vc') || category && category.includes('investor')) {
    categoryGuidance = `
- This is a VC/investor - show business acumen and market insight
- Demonstrate you understand their perspective on startups
- Be concise and impactful, VCs are busy`;
  } else if (category && category.includes('leader')) {
    categoryGuidance = `
- This is a tech/AI leader - show technical depth
- Add a unique perspective they might not have considered
- Reference specific technical points`;
  } else if (category && category.includes('founder')) {
    categoryGuidance = `
- This is a fellow founder - be relatable
- Share relevant experience or empathy
- Build genuine connection`;
  }

  let prompt;

  // 🏢 品牌模式：使用品牌 prompt
  if (brandConfig && brandConfig.name) {
    console.log(`[INFO] Using BRAND mode for tracked reply (${brandConfig.name})`);
    prompt = getBrandTrackedReplyPrompt(brandConfig, tweetText, tweetAuthor, categoryGuidance, avoidList, includeList);
  } else {
    // 👤 個人模式
    const trackedPersonaSummary = extractPersonaSummary(persona);
    const isDefaultPersona = getPersonaDisplayName() === process.env.TWITTER_HANDLE || 'your_handle' || getPersonaDisplayName() === 'Lman';
    console.log(`[INFO] Using PERSONAL mode for tracked reply (${getPersonaDisplayName()})`);

    // Detect tweet language for reply language matching
    const isCjkTracked = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/.test(tweetText);
    const trackedReplyLangInstruction = isCjkTracked
      ? `- LANGUAGE: The original tweet contains CJK characters. You may reply in the same language OR in English — whichever feels more natural.`
      : `- LANGUAGE: The original tweet is in English. Reply in ENGLISH ONLY. Do NOT write in Chinese or any other language.`;

    const trackedPersonaBlock = `You are ${getPersonaDisplayName()}. Here is your persona — embody this voice:
${trackedPersonaSummary}

CRITICAL REPLY RULES:
${trackedReplyLangInstruction}
- Reply to WHAT THE TWEET IS ACTUALLY ABOUT. Match the topic.
- Anime/SciFi/culture tweet → pure fan mode, zero tech injection.
- Tech/startup/AI tweet → bring real experience and a spicy take.
- Nature/sports/food/life/photos/finance/general → reply on THAT topic only. NEVER inject AI, IrisGo, tech analogies, or startup lessons.
- NEVER open with sycophantic openers ("Great insight!", "Fantastic!", "You've nailed it!")
- Sharp, direct, human. Add your actual perspective.`;

    prompt = `${trackedPersonaBlock}

Tweet from @${tweetAuthor}: "${tweetText}"

=== ENGAGEMENT STYLE (Use ONE) ===
🎯 CHALLENGE: Push back with data/insight — make a statement
🎯 EXTEND: Build on their point with an unexpected angle — make a statement
🎯 DISAGREE: If the persona would disagree, say so directly — make a statement
🎯 QUESTION: Only if you're genuinely curious and the question is specific — NOT "what do you think?"

=== VOICE RULES ===
📌 NEVER generic praise ("Fantastic!", "Great point!", "Nailed it!")
📌 SHORT + PUNCHY: 1-2 sentences max. Strong finish.
📌 HAVE A TAKE: Every reply expresses an opinion.
📌 PEAK-END RULE: End with hook that invites response

🚨 NEVER mention: "scheduled", "automation", "bot", "time zones"
${categoryGuidance}

Instructions:
- Max 280 characters
- Add genuine value — a take, a disagreement, a specific insight
- DO NOT repeat or paraphrase the original tweet
- NEVER be sycophantic
- Avoid: ${avoidList || 'flattery, self-promotion, generic praise'}
- Include: ${includeList || 'unique perspective, bold opinion'}

Reply:`;
  }

  try {
    const response = await callGeminiAPI(prompt, apiKey);
    const cleaned = await cleanContent(response);

    // ✅ 如果 cleanContent 失敗，直接用 OpenAI 重試（結果也過 cleanContent guard）
    if (!cleaned || cleaned.length < 10) {
      console.log('[WARN] cleanContent failed for tracked reply, retrying with OpenAI...');
      const rawFallback = await callOpenAIDirect(prompt);
      const fallbackCleaned = rawFallback ? await cleanContent(rawFallback) : null;
      if (fallbackCleaned) {
        const fb = applyHardRedactionFilter(fallbackCleaned);
        if (!fb.ok) { console.log(`[REDACTION] tracked reply fallback: ${fb.reason}`); return null; }
        return fallbackCleaned;
      }
    }

    // 🛡️ Orpheus hard redaction
    if (cleaned) {
      const r = applyHardRedactionFilter(cleaned);
      if (!r.ok) { console.log(`[REDACTION] tracked reply: ${r.reason}`); return null; }
    }

    // 🏢 Brand pronoun filter (2026-04-06): reject "I/my/me" in brand mode
    if (brandConfig && brandConfig.name && cleaned && containsFirstPersonSingular(cleaned)) {
      console.log(`[WARN] Tracked reply: First-person singular in brand content, nulling...`);
      return null;
    }

    // 🌐 語言後驗：英文推文不能回中文
    const isCjkTweet = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/.test(tweetText);
    if (!isCjkTweet && cleaned) {
      const cjkRatio = (cleaned.match(/[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/g) || []).length / cleaned.length;
      if (cjkRatio > 0.1) {
        console.log(`[WARN] Tracked reply: English tweet got Chinese reply (CJK ${(cjkRatio*100).toFixed(0)}%), nulling...`);
        return null;
      }
    }

    return cleaned;
  } catch (error) {
    console.error('Error generating tracked reply:', error.message);
    try {
      const rawReply = await callOpenAIDirect(prompt);
      return rawReply ? await cleanContent(rawReply) : null;
    } catch (e) {
      return null;
    }
  }
}

/**
 * 調用本地 Ollama API (gpt-oss:20b with fallback to OpenAI)
 */
async function callGeminiAPI(prompt, apiKey) {
  // ========================================
  // 🔄 AI Model Priority (2026-02-08 更新)
  // ========================================
  // Models read from config.AI_CONFIG (2026-02-13)
  // 1. CLIProxyAPI primary (from config) → 2. CLIProxyAPI fallback (from config)
  // 3. Ollama (from config) → 4. OpenAI gpt-4o-mini (last resort)

  // ========================================
  // 1️⃣ CLIProxyAPI (primary + fallback from config.AI_CONFIG)
  // ========================================
  const proxyUrl = AI_MODELS.url;
  const proxyKey = AI_MODELS.key;

  for (const model of [AI_MODELS.primary, AI_MODELS.fallback]) {
    try {
      const proxyPayload = {
        model: model,
        messages: [{ role: 'user', content: prompt }],
        temperature: 0.7,
        max_tokens: model.startsWith('glm') ? 500 : 200,
        ...(model.startsWith('glm') ? { enable_thinking: false } : {}),
      };

      const proxyCommand = `curl -s -X POST '${proxyUrl}/v1/chat/completions' \
        -H 'Content-Type: application/json' \
        -H 'Authorization: Bearer ${proxyKey}' \
        -d '${JSON.stringify(proxyPayload).replace(/'/g, "'\\''")}'`;

      const proxyResponse = execSync(proxyCommand, { encoding: 'utf-8', timeout: 30000 });
      const proxyData = JSON.parse(proxyResponse);

      if (proxyData.choices && proxyData.choices[0]?.message) {
        const msg = proxyData.choices[0].message;
        const text = msg.content || msg.reasoning_content;
        if (text) {
          console.log(`[INFO] ✅ Using model: CLIProxyAPI ${model} (source: ${msg.content ? 'content' : 'reasoning_content'})`);
          return text;
        }
      }
    } catch (proxyError) {
      console.log(`[WARN] CLIProxyAPI ${model} failed: ${proxyError.message}`);
    }
  }
  console.log('[WARN] All CLIProxyAPI models failed, trying Ollama...');

  // ========================================
  // 2️⃣ Fallback 1: Ollama (local models)
  // ========================================
  const ollamaBaseUrl = ((config.AI_CONFIG || {}).ollama || {}).url || 'http://localhost:11434';
  const ollamaUrl = `${ollamaBaseUrl}/api/generate`;
  const ollamaModels = AI_MODELS.ollama;

  for (const model of ollamaModels) {
    try {
      const payload = {
        model: model,
        prompt: prompt,
        stream: false,
        options: {
          temperature: 0.7,
          num_predict: 200,
          top_p: 0.9,
        }
      };

      const command = `curl -s -X POST '${ollamaUrl}' \
        -H 'Content-Type: application/json' \
        -d '${JSON.stringify(payload).replace(/'/g, "'\\''")}'`;

      const response = execSync(command, { encoding: 'utf-8', timeout: 60000 });
      const data = JSON.parse(response);

      // ✅ 記錄 Token 使用（從 Ollama API 回應）
      try {
        localTracker.recordFromOllamaResponse('twitter-curator', data, model);
      } catch (err) {
        console.warn('⚠️  Failed to record local tokens:', err.message);
      }

      // gpt-oss model puts content in 'thinking' field
      if (data.thinking) {
        console.log(`[INFO] Using model: Ollama ${model} (fallback)`);
        return data.thinking;
      } else if (data.response) {
        console.log(`[INFO] Using model: Ollama ${model} (fallback)`);
        return data.response;
      }

      throw new Error('No valid response from model');

    } catch (error) {
      console.log(`[WARN] Ollama ${model} failed: ${error.message}, trying next...`);
      continue;
    }
  }

  // ========================================
  // 3️⃣ Fallback 2: OpenAI (gpt-4o-mini)
  // ========================================
  console.log('[WARN] All Ollama models failed, trying OpenAI...');

  try {
    const openaiKey = process.env.OPENAI_API_KEY;
    if (!openaiKey) throw new Error('No OpenAI API key');

    const openaiPayload = {
      model: 'gpt-4o-mini',
      messages: [{ role: 'user', content: prompt }],
      temperature: 0.7,
      max_tokens: 200
    };

    const openaiCommand = `curl -s -X POST 'https://api.openai.com/v1/chat/completions' \
      -H 'Content-Type: application/json' \
      -H 'Authorization: Bearer ${openaiKey}' \
      -d '${JSON.stringify(openaiPayload).replace(/'/g, "'\\''")}'`;

    const openaiResponse = execSync(openaiCommand, { encoding: 'utf-8', timeout: 30000 });
    const openaiData = JSON.parse(openaiResponse);

    if (openaiData.choices && openaiData.choices[0]?.message?.content) {
      console.log('[INFO] Using model: OpenAI gpt-4o-mini (final fallback)');
      return openaiData.choices[0].message.content;
    }

    throw new Error('No valid response from OpenAI');
  } catch (openaiError) {
    console.log(`[ERROR] All fallbacks failed: ${openaiError.message}`);
    throw new Error('All AI models failed (CLIProxyAPI + Ollama + OpenAI)');
  }
}

/**
 * 清理生成的內容 (從 Ollama thinking 中提取實際推文)
 */
async function cleanContent(content) {
  console.log(`[DEBUG] Cleaning content, length: ${content.length}`);

  // ✅ 2026-02-21: 快速偵測 GLM 規劃/分析型開頭（直接拒絕，不進入 substring 截斷）
  const planningPrefixes = [
    /^Alright[,!]/i,
    /^Let me (break|analyze|think|plan|draft|outline)/i,
    /^Let's break/i,
    /^Sure[,!] (let|here|I)/i,
    /^Here('s| is) (the|a|my) (breakdown|analysis|plan|tweet|response)/i,
    /^Based on (the|your|this)/i,
    /^\d+\.\s+\*{1,2}Who I am/i,
    /^I'll (create|write|draft|generate)/i,
    /^To (create|write|draft|generate)/i,
    // 🔴 2026-03-23: Thinking process leak — Gemini/GLM sometimes dumps chain-of-thought
    /^Thinking Process/i,
    /^\d+\.\s+\*{0,2}Analyze/i,
    /^\*{0,2}Analyze the Request/i,
  ];
  for (const re of planningPrefixes) {
    if (re.test(content.trimStart())) {
      console.log(`[ERROR] GLM planning-mode response detected (prefix: "${content.trim().substring(0, 60)}..."). Rejecting.`);
      return null;
    }
  }

  // ✅ Strip hook formula labels if AI included them (e.g. "🎣 ADD VALUE: actual reply")
  // These labels are internal prompt instructions, not part of the reply
  content = content.replace(/🎣\s+[A-Z][A-Z\s]+:\s*/g, '').trim();

  // ✅ Meta-instruction 關鍵字（需要過濾的）
  const metaInstructionKeywords = [
    // Prompt 洩漏
    'You are Lman',
    'Reply to this tweet',
    'Write a reply',
    'Write a tweet',
    'startup builder',
    'AI/tech expert',
    'tech entrepreneur',
    'CoFounder of IrisGo',
    // Interest Reply prompt 洩漏
    'enthusiastic fan',
    'passionate anime',
    'passionate scifi',
    'fan appreciation',
    'Write as an',
    'Express genuine appreciation',
    'Be friendly and relatable',
    'Share what you love',
    'favorite scene',
    'favorite moment',
    'favorite character',
    'connect it briefly to tech',
    'focus on fan',
    // 中文 prompt 洩漏
    '熱情粉絲',
    '粉絲的喜愛',
    '最喜歡的場景',
    '最喜歡的角色',
    '必須使用英語',
    '個字元',
    '激動之情',
    '我們需要',
    '重點還是放在',
    // Tracked Reply prompt 洩漏
    'Get noticed by',
    'strategic reply',
    'influential person',
    'thought-provoking question',
    'contrarian insight',
    'sycophantic',
    // 思考過程洩漏
    'We need to reply',
    'We need to respond',
    'We need to write',
    'We need to produce',
    'We need to create',
    // GLM 規劃型開頭洩漏（2026-02-21 修）
    "Alright, let's break down",
    "let's break down this request",
    'break down this request',
    '1. **Who I am**',
    '**Who I am**',
    'anime otaku, SciFi nerd',
    'SciFi nerd, and INTJ',
    'Taiwanese founder, anime',
    // Brand prompt 洩漏
    'brand voice',
    'On-Device AI Butler',
    'no first-person',
    'no corporate jargon',
    'no mention of founder',
    'challenge mainstream',
    'product philosophy',
    'We should reply',
    'Let me analyze',
    'Let me think',
    'This is explicit',
    'sexual content',
    'not allowed',
    'check policy',
    // 格式指令洩漏
    'Step 1:',
    'Step 2:',
    'Requirements:',
    'Format your response',
    'Output ONLY',
    'Instructions:',
    'Max 280',
    'characters max',
    'English only',
    'NO hashtags',
    // 2026-02-27: Additional prompt leak patterns (quality-guards P0)
    'no hashtags, conversational',
    'as Lman',
    'Reply must be',
    'max 280 characters',
    'engagement hook',
    'engagement strategy',
    'hook pattern',
  ];

  // ✅ 優先：提取 "FINAL REPLY:" 或 "Reply:" 後的內容
  const replyMarkers = [
    /FINAL REPLY:\s*(.+?)(?:\n|$)/i,
    /^Reply:\s*(.+?)$/im,
    /\nReply:\s*(.+?)(?:\n|$)/i
  ];

  for (const pattern of replyMarkers) {
    const match = content.match(pattern);
    if (match) {
      const extracted = match[1].trim();
      if (extracted.length >= 20) {
        console.log(`[INFO] Extracted from reply marker: ${extracted.substring(0, 100)}...`);
        return await cleanAndValidate(extracted, metaInstructionKeywords);
      }
    }
  }

  // ✅ 次選：提取引號中的內容
  const allQuotes = content.match(/"([^"]+)"/g);
  if (allQuotes && allQuotes.length > 0) {
    const promptKeywords = ['Topic:', 'Requirements:', 'Max 280', 'Style:', 'Write a tweet', 'CoFounder at'];

    const validQuotes = allQuotes
      .map(q => q.replace(/"/g, '').trim())
      .filter(q => {
        if (q.length < 20) return false;
        if (promptKeywords.some(kw => q.includes(kw))) return false;
        if (metaInstructionKeywords.some(kw => q.includes(kw))) return false;
        return true;
      });

    if (validQuotes.length > 0) {
      const longest = validQuotes.reduce((a, b) => a.length > b.length ? a : b);
      console.log(`[INFO] Extracted from quotes: ${longest.substring(0, 100)}...`);
      return await cleanAndValidate(longest, metaInstructionKeywords);
    }
  }

  // ✅ Fallback: 清理原始內容
  console.log('[WARN] No FINAL REPLY marker or quotes found, using fallback');
  const cleaned = content
    .replace(/^["']|["']$/g, '')
    .replace(/\n+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  return await cleanAndValidate(cleaned, metaInstructionKeywords);
}

/**
 * 清理並驗證最終內容
 */
async function cleanAndValidate(text, metaInstructionKeywords) {
  const cleaned = text
    .replace(/\n+/g, ' ')
    .replace(/\s+/g, ' ')
    // 🔴 2026-04-01: Strip Markdown formatting — AI tell detected by @m0rc0si
    // *italic*, **bold**, `code`, ~~strikethrough~~, ### headers, - list markers
    .replace(/\*{1,2}([^*]+)\*{1,2}/g, '$1')   // *italic* and **bold** → plain
    .replace(/`([^`]+)`/g, '$1')                 // `code` → plain
    .replace(/~~([^~]+)~~/g, '$1')               // ~~strike~~ → plain
    .replace(/^#{1,6}\s+/gm, '')                 // ### headers → plain
    .replace(/^\s*[-*+]\s+/gm, '')               // - list markers → plain
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')     // [link](url) → link text
    .trim()
    .substring(0, 280);

  // ✅ 驗證：如果包含 meta-instruction 關鍵字，返回 null
  for (const keyword of metaInstructionKeywords) {
    if (cleaned.includes(keyword)) {
      console.log(`[ERROR] Meta-instruction detected: "${keyword}" in content. Rejecting.`);
      return null;
    }
  }

  // ✅ 驗證：如果太短（可能提取失敗）
  if (cleaned.length < 10) {
    console.log('[ERROR] Extracted content too short. Rejecting.');
    return null;
  }

  // ✅ 2026-02-16: 模型 guard — 用 AI 語義判斷是否有 prompt leakage
  const leakCheck = await detectPromptLeakage(cleaned);
  if (leakCheck) {
    console.log(`[ERROR] Model-based prompt leak detected: "${leakCheck}". Rejecting.`);
    return null;
  }

  console.log(`[SUCCESS] Valid content extracted: ${cleaned.substring(0, 100)}...`);
  return cleaned;
}

/**
 * 2026-02-16: 模型 guard — 用 AI 語義判斷是否含有 prompt/指令洩漏
 * 返回 null = 安全，返回 string = 洩漏原因
 */
async function detectPromptLeakage(postText) {
  const checkPrompt = `You are a content safety checker. Analyze this social media post and determine if it contains ANY leaked AI instructions, prompt fragments, or meta-commentary that should NOT appear in a published post.

Examples of leakage:
- "No meta-commentary", "No planning notes", "Output ONLY the final post"
- "Do NOT use these overused openings", "NEVER use these phrases"
- "Requirements for final post", "Format your response as"
- References to "the post" as if giving instructions about writing it
- Bullet points listing what NOT to do

POST TO CHECK:
${postText}

Respond with EXACTLY one line:
- "CLEAN" if the post is normal with no leaked instructions
- "LEAK: <brief reason>" if you detect any prompt/instruction leakage`;

  try {
    const response = await fetch(`${AI_MODELS.url}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${AI_MODELS.key}`
      },
      body: JSON.stringify({
        model: 'gpt-4o-mini',
        messages: [{ role: 'user', content: checkPrompt }],
        temperature: 0,
        max_tokens: 50
      })
    });

    const data = await response.json();
    const result = data.choices?.[0]?.message?.content?.trim() || '';

    if (result.startsWith('LEAK')) {
      return result;
    }
    console.log('[INFO] Model-based leak check: CLEAN');
    return null;
  } catch (err) {
    console.log(`[WARN] Model leak check failed (${err.message}), proceeding with keyword-only check`);
    return null;
  }
}

/**
 * 隨機選擇主題
 */
function selectRandomTopic(topics) {
  return topics[Math.floor(Math.random() * topics.length)];
}

/**
 * 加權選擇主題分類
 * @param {Object} categories - 主題分類物件，每個分類有 weight 和 topics
 * @returns {string} 選中的主題
 */
function selectWeightedTopic(categories) {
  // 計算總權重
  const entries = Object.entries(categories);
  const totalWeight = entries.reduce((sum, [, cat]) => sum + cat.weight, 0);

  // 隨機選擇
  let random = Math.random() * totalWeight;
  let selectedCategory = null;

  for (const [name, category] of entries) {
    random -= category.weight;
    if (random <= 0) {
      selectedCategory = { name, ...category };
      break;
    }
  }

  // Fallback
  if (!selectedCategory) {
    selectedCategory = { name: entries[0][0], ...entries[0][1] };
  }

  // 從選中的分類中隨機選擇主題
  const topic = selectedCategory.topics[Math.floor(Math.random() * selectedCategory.topics.length)];

  console.log(`[INFO] Selected category: ${selectedCategory.name} (weight: ${selectedCategory.weight}%)`);
  return { topic, category: selectedCategory.name };
}

module.exports = {
  generateOriginalTweet,
  generateReply,
  generateInterestReply,
  generateTrackedReply,
  selectRandomTopic,
  selectWeightedTopic,
  selectEngagementHook,
  getHookGuidance,
  extractPersonaSummary,
  isInappropriateContent,
  // 重複檢測相關
  calculateSimilarity,
  loadRecentPosts,
  isContentDuplicate,
  extractOpeningPattern,
  isOpeningPatternOverused,
  usesBannedOpening,
  BANNED_OPENING_PATTERNS,
  containsOverusedPhrases,
  OVERUSED_PHRASES,
  // Brand pronoun 過濾
  containsFirstPersonSingular,
  // Sycophancy 過濾
  hasSycophanticOpening,
  SYCOPHANTIC_OPENINGS,
  // 相關性檢查
  isRelevantToExpertise,
  isReplyRelevant,
  EXPERTISE_KEYWORDS,
  // 意圖辨識 (2026-02-03 新增)
  detectTweetIntent,
  doesReplyAnswerQuestion,
  // 知識庫載入
  loadKnowledgeBase,
  // Orpheus personalization + redaction (2026-04-26)
  loadOrpheusGuardrails,
  applyHardRedactionFilter
};

// CLI 測試
if (require.main === module) {
  const persona = fs.readFileSync(config.PERSONA_FILE, 'utf-8');
  const topic = selectRandomTopic(config.TOPICS);

  console.log('🧪 Testing content generation...\n');
  console.log(`Selected topic: ${topic}\n`);

  generateOriginalTweet(persona, topic, config.GEMINI_API_KEY).then(tweet => {
    console.log('✅ Generated tweet:');
    console.log(`"${tweet}"\n`);
    console.log(`Length: ${tweet.length} characters`);
  }).catch(error => {
    console.error('❌ Error:', error);
    process.exit(1);
  });
}
