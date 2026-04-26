#!/usr/bin/env node

/**
 * Twitter Curator - AI-powered tweet & reply pipeline
 *
 * Features:
 * 1. Publishes original tweets on schedule (configurable hours)
 * 2. Replies to tracked accounts and trending posts in your niche
 * 3. Persona-driven content generation via LLM
 * 4. All posts routed to Discord/Telegram queue — no auto-send
 */

require('dotenv').config();

const puppeteer = require('puppeteer-extra');
const StealthPlugin = require('puppeteer-extra-plugin-stealth');
const fs = require('fs');
const path = require('path');
const config = process.env.CURATOR_CONFIG
  ? require(process.env.CURATOR_CONFIG)
  : require('./config');
const { generateOriginalTweet, generateReply, generateInterestReply, generateTrackedReply, selectRandomTopic, selectWeightedTopic, loadKnowledgeBase } = require('./content-generator');
const { optimize: runOptimizer } = require('./hermes-optimizer');
const { runAllGuards } = require('./quality-guards');

// All posts go through an enqueue module — no auto-send to X.
// Set ORPHEUS_ENQUEUE_PATH to your enqueue module (see README for the expected API contract).
let enqueueOrpheusReply = null;
let enqueueOrpheusPost = null;
if (!process.env.ORPHEUS_ENQUEUE_PATH) {
  console.error('[ORPHEUS] ORPHEUS_ENQUEUE_PATH is not set — posts and replies will be skipped.');
  console.error('[ORPHEUS] Build an enqueue module that exports { enqueueOrpheusPost, enqueueOrpheusReply }.');
} else {
  try {
    ({ enqueueOrpheusReply, enqueueOrpheusPost } = require(process.env.ORPHEUS_ENQUEUE_PATH));
  } catch (e) {
    console.error('[ORPHEUS] Failed to load enqueue module:', e.message);
  }
}

puppeteer.use(StealthPlugin());

// ========================================
// 解析追蹤帳號檔案
// ========================================

function parseTrackedAccounts() {
  try {
    const filePath = config.PATHS.tracked_accounts;
    if (!fs.existsSync(filePath)) {
      console.log('[INFO] No tracked-accounts.md found');
      return { twitter: [], linkedin: [] };
    }

    const content = fs.readFileSync(filePath, 'utf-8');
    const lines = content.split('\n');

    const twitter = [];
    const linkedin = [];
    let currentSection = null;
    let currentCategory = null;

    for (const line of lines) {
      const trimmed = line.trim();

      // 跳過空行
      if (!trimmed) continue;

      // 先檢測 section headers (## 開頭)
      if (trimmed.startsWith('## ')) {
        if (trimmed === '## Twitter Accounts') {
          currentSection = 'twitter';
        } else if (trimmed === '## LinkedIn Accounts') {
          currentSection = 'linkedin';
        } else if (trimmed === '## Notes') {
          currentSection = null;  // 停止解析
        } else {
          // 其他 ## 標題，保持當前 section
        }
        continue;
      }

      // 檢測 category (### 開頭)
      if (trimmed.startsWith('### ')) {
        currentCategory = trimmed.replace('### ', '').toLowerCase();
        continue;
      }

      // 跳過註解 (# 開頭但不是 ##/###)
      if (trimmed.startsWith('#')) continue;

      // 跳過其他 markdown 語法
      if (trimmed.startsWith('---') || trimmed.startsWith('- ')) continue;

      // 解析帳號
      if (currentSection === 'twitter') {
        // 取 # 前面的部分，移除 @ 符號和空白
        const username = trimmed.split('#')[0].replace(/^@/, '').trim();
        if (username && !username.includes(' ')) {
          twitter.push({
            username,
            category: currentCategory || 'general',
            priority: getPriority(currentCategory)
          });
        }
      } else if (currentSection === 'linkedin') {
        // 取 # 前面的部分，移除空白
        const username = trimmed.split('#')[0].trim();
        if (username && !username.includes(' ')) {
          linkedin.push({
            username,
            category: currentCategory || 'general',
            priority: getPriority(currentCategory)
          });
        }
      }
    }

    console.log(`[INFO] Parsed tracked accounts: ${twitter.length} Twitter, ${linkedin.length} LinkedIn`);
    return { twitter, linkedin };

  } catch (error) {
    console.error('[ERROR] Failed to parse tracked accounts:', error.message);
    return { twitter: [], linkedin: [] };
  }
}

function getPriority(category) {
  if (!category) return 5;
  // 優先級：Infrastructure > DevOps > AI/ML Engineers > Founders > VCs/低優先
  // priority 1 = 最高 (weight 4x), priority 5 = 最低 (weight 1x)
  // ⚠️ 順序很重要：先檢測 "低優先" 再檢測 "ai"，避免 "ai companies (低優先)" 被誤判
  if (category.includes('低優先') || category.includes('vc') || category.includes('investor')) return 5;
  if (category.includes('infrastructure') || category.includes('networking')) return 1;
  if (category.includes('devops') || category.includes('sre')) return 2;
  if (category.includes('ai') || category.includes('ml') || category.includes('engineer')) return 3;
  if (category.includes('founder') || category.includes('cloud') || category.includes('platform')) return 4;
  return 4;
}

// ========================================
// 日誌系統
// ========================================

function log(message, level = 'INFO') {
  const timestamp = new Date().toISOString();
  const logMessage = `[${timestamp}] [${level}] ${message}`;
  console.log(logMessage);

  try {
    fs.appendFileSync(config.PATHS.logs, logMessage + '\n');
  } catch (error) {
    console.error('Failed to write log:', error);
  }
}

// ========================================
// 數據持久化
// ========================================

function loadJSON(filepath, defaultValue = []) {
  try {
    if (fs.existsSync(filepath)) {
      return JSON.parse(fs.readFileSync(filepath, 'utf-8'));
    }
  } catch (error) {
    log(`Error loading ${filepath}: ${error.message}`, 'ERROR');
  }
  return defaultValue;
}

function saveJSON(filepath, data) {
  try {
    fs.writeFileSync(filepath, JSON.stringify(data, null, 2));
  } catch (error) {
    log(`Error saving ${filepath}: ${error.message}`, 'ERROR');
  }
}

// ========================================
// 每日限制檢查
// ========================================

function getDailyStats() {
  const stats = loadJSON(config.PATHS.daily_stats, {});
  const today = new Date().toISOString().split('T')[0];

  if (!stats[today]) {
    stats[today] = { posts: 0, replies: 0, total: 0 };
  }

  return { stats, today };
}

function canPost() {
  const { stats, today } = getDailyStats();
  const todayStats = stats[today];

  if (todayStats.posts >= config.DAILY_LIMITS.max_posts) {
    log('Daily post limit reached', 'WARN');
    return false;
  }

  if (todayStats.total >= config.DAILY_LIMITS.max_total) {
    log('Daily total limit reached', 'WARN');
    return false;
  }

  // 🆕 2026-02-02: 檢查 POSTING_SCHEDULE 間隔時間
  if (config.POSTING_SCHEDULE && config.POSTING_SCHEDULE.min_interval_hours) {
    const minIntervalHours = config.POSTING_SCHEDULE.min_interval_hours;
    const posted = loadJSON(config.PATHS.posted, []);

    if (posted.length > 0) {
      const lastPost = posted[posted.length - 1];
      const lastPostTime = new Date(lastPost.timestamp);
      const now = new Date();
      const hoursSinceLastPost = (now - lastPostTime) / (1000 * 60 * 60);

      if (hoursSinceLastPost < minIntervalHours) {
        log(`⏱️  Posting schedule: Last post was ${hoursSinceLastPost.toFixed(1)}h ago, need ${minIntervalHours}h interval`, 'WARN');
        return false;
      }
      log(`✅ Interval check passed: ${hoursSinceLastPost.toFixed(1)}h since last post (min: ${minIntervalHours}h)`);
    }
  }

  return true;
}

function canReply() {
  const { stats, today } = getDailyStats();
  const todayStats = stats[today];

  if (todayStats.replies >= config.DAILY_LIMITS.max_replies) {
    log('Daily reply limit reached', 'WARN');
    return false;
  }

  if (todayStats.total >= config.DAILY_LIMITS.max_total) {
    log('Daily total limit reached', 'WARN');
    return false;
  }

  return true;
}

function incrementPostCount() {
  const { stats, today } = getDailyStats();
  stats[today].posts++;
  stats[today].total++;
  saveJSON(config.PATHS.daily_stats, stats);
}

function incrementReplyCount() {
  const { stats, today } = getDailyStats();
  stats[today].replies++;
  stats[today].total++;
  saveJSON(config.PATHS.daily_stats, stats);
}

// ========================================
// 隨機延遲
// ========================================

function randomDelay(min = config.DELAYS.min, max = config.DELAYS.max) {
  const delay = Math.floor(Math.random() * (max - min + 1)) + min;
  return new Promise(resolve => setTimeout(resolve, delay));
}

// ========================================
// 計算文本相似度 (簡單的 Jaccard 相似度)
// ========================================

function calculateSimilarity(text1, text2) {
  const words1 = new Set(text1.toLowerCase().split(/\s+/));
  const words2 = new Set(text2.toLowerCase().split(/\s+/));

  const intersection = new Set([...words1].filter(x => words2.has(x)));
  const union = new Set([...words1, ...words2]);

  return intersection.size / union.size;
}

// ========================================
// 帳號切換 (Delegate Mode)
// ========================================

async function switchToAccount(page, targetHandle, maxRetries = 3) {
  try {
    log(`Switching to @${targetHandle}...`);

    for (let attempt = 1; attempt <= maxRetries; attempt++) {
      // Check current account
      const currentHandle = await page.evaluate(() => {
        const el = document.querySelector('[data-testid="SideNav_AccountSwitcher_Button"]');
        return el ? el.textContent.toLowerCase() : '';
      });

      if (currentHandle.includes(targetHandle.toLowerCase())) {
        log(`Already on @${targetHandle} ✓`);
        return true;
      }

      if (attempt > 1) {
        log(`Retry ${attempt}/${maxRetries}: Still on wrong account, retrying switch...`, 'WARN');
      }

      // Click account switcher
      const switcher = await page.waitForSelector('[data-testid="SideNav_AccountSwitcher_Button"]', { timeout: 10000 });
      await switcher.click();
      await randomDelay(1500, 2500);

      // Find and click the target account
      const accounts = await page.$$('[data-testid="UserCell"]');
      let found = false;
      for (const account of accounts) {
        const text = await account.evaluate(el => el.textContent);
        if (text.toLowerCase().includes(targetHandle.toLowerCase())) {
          log(`Found @${targetHandle}, clicking...`);
          await account.click();
          await randomDelay(1500, 2500);

          // Handle delegate account confirmation dialog
          // Twitter shows "You're about to switch to a delegate account" dialog
          // The "Switch accounts" button has no testid, find by text
          try {
            await randomDelay(1000, 1500);
            const switchButton = await page.evaluateHandle(() => {
              const buttons = document.querySelectorAll('button, [role="button"]');
              for (const btn of buttons) {
                if (btn.textContent.trim() === 'Switch accounts') {
                  return btn;
                }
              }
              return null;
            });

            if (switchButton && switchButton.asElement()) {
              log('Confirming delegate switch...');
              await switchButton.asElement().click();
              await randomDelay(2000, 3000);
            }
          } catch (e) {
            // No confirmation dialog, might be switching to own account
            log(`No confirmation dialog: ${e.message}`);
          }

          found = true;
          break;
        }
      }

      if (!found) {
        log(`Account @${targetHandle} not found in switcher`, 'WARN');
        return false;
      }

      // Navigate back to home to trigger account context
      await page.goto('https://twitter.com/home', { waitUntil: 'networkidle2' });
      await randomDelay(2000, 3000);

      // VERIFY the switch actually worked
      const verifyHandle = await page.evaluate(() => {
        const el = document.querySelector('[data-testid="SideNav_AccountSwitcher_Button"]');
        return el ? el.textContent.toLowerCase() : '';
      });

      if (verifyHandle.includes(targetHandle.toLowerCase())) {
        log(`Switched to @${targetHandle} ✓ (verified)`);
        return true;
      }

      log(`Switch verification failed (got: ${verifyHandle}), will retry...`, 'WARN');
      await randomDelay(2000, 3000);
    }

    log(`Failed to switch to @${targetHandle} after ${maxRetries} attempts`, 'ERROR');
    return false;

  } catch (error) {
    log(`Switch account error: ${error.message}`, 'ERROR');
    return false;
  }
}

// ========================================
// Twitter 登入
// ========================================

async function loginToTwitter(page) {
  try {
    log('Checking Twitter login status...');

    await page.goto('https://twitter.com/home', { waitUntil: 'networkidle2' });
    await randomDelay(2000, 3000);

    const isLoggedIn = await page.evaluate(() => {
      return !window.location.href.includes('/login') &&
             !window.location.href.includes('/i/flow/login');
    });

    if (isLoggedIn) {
      log('Already logged in! ✓');

      // Handle delegate mode - switch to target account if configured
      if (config.DELEGATE_MODE && config.DELEGATE_MODE.enabled) {
        const switched = await switchToAccount(page, config.DELEGATE_MODE.target_account);
        if (!switched) {
          log(`Failed to switch to @${config.DELEGATE_MODE.target_account}`, 'ERROR');
          return false;
        }
      }

      return true;
    }

    log('Not logged in. Please login manually...', 'WARN');

    if (!page.url().includes('/login')) {
      await page.goto('https://twitter.com/login', { waitUntil: 'networkidle2' });
    }

    await page.waitForFunction(
      () => {
        return window.location.href.includes('/home') ||
               window.location.href === 'https://twitter.com/';
      },
      { timeout: 300000 }
    );

    await randomDelay(2000, 3000);
    log('Login successful!');

    return true;

  } catch (error) {
    log(`Login error: ${error.message}`, 'ERROR');
    return false;
  }
}

// ========================================
// ========================================
// 每日自動更新粉絲數（每次 session 最多寫一次）
// ========================================

async function updateFollowerCount(page) {
  const trackingPath = path.join(__dirname, 'follower-tracking.json');
  const today = new Date().toISOString().split('T')[0];
  try {
    // Load existing data
    let tracking = { account: '@your_handle', goal: 10000, snapshots: [] };
    try { tracking = JSON.parse(fs.readFileSync(trackingPath, 'utf-8')); } catch {}

    // Don't re-fetch if already captured today
    const snaps = tracking.snapshots || [];
    if (snaps.some(s => s.date === today)) {
      log('Follower count already captured today, skipping');
      return;
    }

    const handle = process.env.TWITTER_HANDLE || 'your_handle';
    log(`Fetching follower count for @${handle}...`);
    await page.goto(`https://twitter.com/${handle}`, { waitUntil: 'networkidle2', timeout: 20000 });
    await new Promise(r => setTimeout(r, 2000));

    const count = await page.evaluate(() => {
      // Try aria-label on followers link first
      const links = document.querySelectorAll('a[href$="/followers"]');
      for (const link of links) {
        const spans = link.querySelectorAll('span');
        for (const span of spans) {
          const txt = span.textContent.trim();
          // Match numbers like "1,375" or "1.4K" or "2M"
          if (/^[\d,]+$/.test(txt) || /^\d+(\.\d+)?[KMB]$/i.test(txt)) {
            return txt;
          }
        }
      }
      // Fallback: look for the text pattern near "Followers"
      const allSpans = document.querySelectorAll('span');
      for (let i = 0; i < allSpans.length; i++) {
        if (allSpans[i].textContent.trim() === 'Followers' && i > 0) {
          const val = allSpans[i - 1]?.textContent.trim();
          if (val && /^[\d,]+$/.test(val)) return val;
        }
      }
      return null;
    });

    if (!count) {
      log('Could not extract follower count from profile page', 'WARN');
      return;
    }

    // Parse to number (handle K/M suffix)
    let num = parseInt(count.replace(/,/g, ''), 10);
    if (isNaN(num)) {
      const kMatch = count.match(/^([\d.]+)K$/i);
      const mMatch = count.match(/^([\d.]+)M$/i);
      if (kMatch) num = Math.round(parseFloat(kMatch[1]) * 1000);
      else if (mMatch) num = Math.round(parseFloat(mMatch[1]) * 1000000);
    }

    if (!num || num < 1) {
      log(`Invalid follower count parsed: "${count}"`, 'WARN');
      return;
    }

    tracking.snapshots = snaps.filter(s => s.date !== today);
    tracking.snapshots.push({ date: today, followers: num });
    // Keep last 90 days
    tracking.snapshots = tracking.snapshots
      .sort((a, b) => b.date.localeCompare(a.date))
      .slice(0, 90);
    fs.writeFileSync(trackingPath, JSON.stringify(tracking, null, 2));
    log(`✅ Follower count updated: ${num.toLocaleString()} (@${handle})`);
  } catch (err) {
    log(`updateFollowerCount error (non-fatal): ${err.message}`, 'WARN');
  }
}

// ========================================
// 發布原創推文
// ========================================

async function postTweet(page, tweetText) {
  // 🛡️ Orpheus v3.1 — post 不再 puppeteer auto-send，改 Discord queue 等真人發送。
  try {
    if (config.DRY_RUN) {
      log(`[DRY RUN] Would enqueue post: "${tweetText}"`, 'INFO');
      return true;
    }

    if (!enqueueOrpheusPost) {
      log(`[SKIP] orpheus-enqueue unavailable — refusing to puppeteer-send tweet.`, 'WARN');
      return false;
    }

    log('Enqueueing tweet → Discord queue...');
    const result = await enqueueOrpheusPost({
      text: tweetText,
      triggerReason: 'twitter-curator scheduled run',
    });

    log(`✅ Tweet enqueued (token=${result.token})`);

    const postedTweets = loadJSON(config.PATHS.posted_tweets);
    postedTweets.push({
      text: tweetText,
      timestamp: new Date().toISOString(),
      enqueuedToken: result.token,
      discordMessageId: result.messageId,
      sendStatus: 'enqueued',
      method: 'orpheus-queue-v3.1',
    });
    saveJSON(config.PATHS.posted_tweets, postedTweets);

    incrementPostCount();
    return true;

  } catch (error) {
    log(`Error enqueueing tweet: ${error.message}`, 'ERROR');
    return false;
  }
}

// ========================================
// 搜尋相關推文
// ========================================

async function searchRelevantTweets(page) {
  try {
    log('Searching for relevant tweets...');

    // 隨機選擇搜尋關鍵詞
    const keywords = config.REPLY_FILTERS.include_keywords;
    const searchTerm = keywords[Math.floor(Math.random() * keywords.length)];

    log(`Searching for: "${searchTerm}"`);

    // 前往搜尋頁面
    const searchUrl = `https://twitter.com/search?q=${encodeURIComponent(searchTerm)}&f=live`;
    await page.goto(searchUrl, { waitUntil: 'networkidle2' });
    await randomDelay(3000, 5000);

    // 等待推文載入
    await page.waitForSelector('article', { timeout: 10000 });

    // 提取推文
    const tweets = await page.evaluate(() => {
      const articles = Array.from(document.querySelectorAll('article'));

      return articles.slice(0, 20).map(article => {
        try {
          const authorElement = article.querySelector('[data-testid="User-Name"]');
          const author = authorElement ? authorElement.textContent : 'Unknown';

          const tweetElement = article.querySelector('[data-testid="tweetText"]');
          const text = tweetElement ? tweetElement.textContent : '';

          const linkElement = article.querySelector('a[href*="/status/"]');
          const tweetId = linkElement ? linkElement.href.split('/status/')[1].split('?')[0] : null;

          return {
            tweetId,
            author,
            text,
            timestamp: new Date().toISOString()
          };
        } catch (e) {
          return null;
        }
      }).filter(t => t && t.tweetId && t.text);
    });

    log(`Found ${tweets.length} tweets`);
    return tweets;

  } catch (error) {
    log(`Error searching tweets: ${error.message}`, 'ERROR');
    return [];
  }
}

// ========================================
// 搜尋興趣相關推文 (Anime/SciFi)
// ========================================

async function searchInterestTweets(page) {
  try {
    const interestConfig = config.INTEREST_ENGAGEMENT;
    if (!interestConfig || !interestConfig.enabled) {
      log('Interest engagement not enabled');
      return [];
    }

    log('🎬 Searching for interest-based tweets (Anime/SciFi)...');

    // 決定搜尋策略：50% 搜尋官方帳號，50% 搜尋關鍵詞
    const searchMethod = Math.random() < 0.5 ? 'account' : 'keyword';

    let searchUrl;

    if (searchMethod === 'account' && interestConfig.official_accounts && interestConfig.official_accounts.length > 0) {
      // 隨機選擇一個官方帳號
      const accounts = [...(interestConfig.official_accounts || []), ...(interestConfig.creator_accounts || [])];
      const account = accounts[Math.floor(Math.random() * accounts.length)];
      log(`Searching tweets from @${account}`);
      searchUrl = `https://twitter.com/search?q=from:${account}&f=live`;
    } else if (interestConfig.keywords && interestConfig.keywords.length > 0) {
      // 隨機選擇一個關鍵詞
      const keyword = interestConfig.keywords[Math.floor(Math.random() * interestConfig.keywords.length)];
      log(`Searching for interest keyword: "${keyword}"`);
      searchUrl = `https://twitter.com/search?q=${encodeURIComponent(keyword)}&f=live`;
    } else {
      log('No interest accounts or keywords configured');
      return [];
    }

    await page.goto(searchUrl, { waitUntil: 'networkidle2' });
    await randomDelay(3000, 5000);

    // 等待推文載入
    try {
      await page.waitForSelector('article', { timeout: 10000 });
    } catch (e) {
      log('No articles found for interest search');
      return [];
    }

    // 提取推文
    const tweets = await page.evaluate(() => {
      const articles = Array.from(document.querySelectorAll('article'));

      return articles.slice(0, 15).map(article => {
        try {
          const authorElement = article.querySelector('[data-testid="User-Name"]');
          const author = authorElement ? authorElement.textContent : 'Unknown';

          const tweetElement = article.querySelector('[data-testid="tweetText"]');
          const text = tweetElement ? tweetElement.textContent : '';

          const linkElement = article.querySelector('a[href*="/status/"]');
          const tweetId = linkElement ? linkElement.href.split('/status/')[1].split('?')[0] : null;

          return {
            tweetId,
            author,
            text,
            isInterestBased: true,  // 標記為興趣導向
            timestamp: new Date().toISOString()
          };
        } catch (e) {
          return null;
        }
      }).filter(t => t && t.tweetId && t.text);
    });

    log(`🎬 Found ${tweets.length} interest-based tweets`);
    return tweets;

  } catch (error) {
    log(`Error searching interest tweets: ${error.message}`, 'ERROR');
    return [];
  }
}

// ========================================
// 搜尋追蹤帳號推文 (VCs, Influencers)
// ========================================

async function searchTrackedAccountTweets(page) {
  try {
    const trackedConfig = config.TRACKED_ACCOUNTS;
    if (!trackedConfig || !trackedConfig.enabled) {
      log('Tracked accounts not enabled');
      return [];
    }

    const { twitter: trackedAccounts } = parseTrackedAccounts();
    if (trackedAccounts.length === 0) {
      log('No tracked Twitter accounts found');
      return [];
    }

    log('🎯 Searching for tweets from tracked accounts...');

    // 2026-02-16: 修復 — 嘗試 10 個帳號（原本只試 3 個，94% 失敗後 fallback 到隨機）
    const MAX_CANDIDATES = 10;

    // 按優先級加權隨機排序
    const weightedAccounts = [];
    for (const account of trackedAccounts) {
      const weight = Math.max(1, 5 - account.priority);
      for (let i = 0; i < weight; i++) {
        weightedAccounts.push(account);
      }
    }

    // Shuffle weighted array then deduplicate by username
    const shuffled = weightedAccounts.sort(() => Math.random() - 0.5);
    const seen = new Set();
    const candidates = [];
    for (const account of shuffled) {
      if (!seen.has(account.username)) {
        seen.add(account.username);
        candidates.push(account);
      }
      if (candidates.length >= MAX_CANDIDATES) break;
    }

    // 2026-02-16: 收集多個帳號的推文，不再找到第一個就 return
    const allTrackedTweets = [];
    let searchedCount = 0;
    let foundCount = 0;

    for (const selectedAccount of candidates) {
      searchedCount++;
      log(`🎯 [${searchedCount}/${candidates.length}] Trying: @${selectedAccount.username} (${selectedAccount.category}, P${selectedAccount.priority})`);

      const searchUrl = `https://twitter.com/search?q=from:${selectedAccount.username}&f=live`;
      await page.goto(searchUrl, { waitUntil: 'networkidle2' });
      await randomDelay(2000, 4000);

      try {
        await page.waitForSelector('article', { timeout: 8000 });
      } catch (e) {
        log(`  ❌ No tweets from @${selectedAccount.username}`);
        continue;
      }

      const tweets = await page.evaluate((accountInfo) => {
        const articles = Array.from(document.querySelectorAll('article'));

        return articles.slice(0, 5).map(article => {
          try {
            const authorElement = article.querySelector('[data-testid="User-Name"]');
            const author = authorElement ? authorElement.textContent : 'Unknown';

            const tweetElement = article.querySelector('[data-testid="tweetText"]');
            const text = tweetElement ? tweetElement.textContent : '';

            const linkElement = article.querySelector('a[href*="/status/"]');
            const tweetId = linkElement ? linkElement.href.split('/status/')[1].split('?')[0] : null;

            return {
              tweetId,
              author,
              text,
              isTrackedAccount: true,
              trackedCategory: accountInfo.category,
              trackedPriority: accountInfo.priority,
              timestamp: new Date().toISOString()
            };
          } catch (e) {
            return null;
          }
        }).filter(t => t && t.tweetId && t.text);
      }, selectedAccount);

      if (tweets.length > 0) {
        log(`  ✅ Found ${tweets.length} tweets from @${selectedAccount.username}`);
        allTrackedTweets.push(...tweets);
        foundCount++;

        // AK Watcher: save @karpathy tweets to queue for watch-karpathy.sh
        if (selectedAccount.username === 'karpathy') {
          try {
            const fs = require('fs');
            const queuePath = `${process.env.HOME}/.claude/skills/ak/karpathy-queue.json`;
            let queue = [];
            try { queue = JSON.parse(fs.readFileSync(queuePath, 'utf8')); } catch(e) {}
            const existingIds = new Set(queue.map(t => t.tweetId));
            const newTweets = tweets.filter(t => !existingIds.has(t.tweetId)).map(t => ({
              tweetId: t.tweetId,
              text: t.text,
              savedAt: new Date().toISOString()
            }));
            if (newTweets.length > 0) {
              queue.unshift(...newTweets);
              queue = queue.slice(0, 50); // keep last 50
              fs.writeFileSync(queuePath, JSON.stringify(queue, null, 2));
              log(`  🧠 AK Watcher: saved ${newTweets.length} new @karpathy tweets to queue`);
            }
          } catch(e) {
            log(`  ⚠️  AK Watcher write failed: ${e.message}`);
          }
        }

        // 找到 3 個帳號的推文就夠了，不用搜完全部 10 個
        if (foundCount >= 3) {
          log(`🎯 Found tweets from ${foundCount} accounts, stopping search`);
          break;
        }
      } else {
        log(`  ❌ No usable tweets from @${selectedAccount.username}`);
      }
    }

    log(`🎯 Tracked search: ${foundCount}/${searchedCount} accounts had tweets, ${allTrackedTweets.length} total tweets`);
    return allTrackedTweets;

  } catch (error) {
    log(`Error searching tracked account tweets: ${error.message}`, 'ERROR');
    return [];
  }
}

// ========================================
// 篩選值得回覆的推文
// ========================================

function isLikelyBot(author) {
  const botConfig = config.REPLY_FILTERS.bot_detection;
  if (!botConfig || !botConfig.enabled) return false;

  const authorLower = (author || '').toLowerCase();

  // Extract handle from "Display Name@handle·1m" format
  const handleMatch = authorLower.match(/@([a-z0-9_]+)/);
  const handle = handleMatch ? handleMatch[1] : authorLower;

  // Check known bots
  if (botConfig.known_bots && botConfig.known_bots.some(b => authorLower.includes(b.toLowerCase()))) {
    return true;
  }

  // Check handle suffixes
  if (botConfig.handle_suffixes && botConfig.handle_suffixes.some(s => handle.endsWith(s.toLowerCase()))) {
    return true;
  }

  // Check name keywords
  if (botConfig.name_keywords && botConfig.name_keywords.some(kw => authorLower.includes(kw.toLowerCase()))) {
    return true;
  }

  // Check crypto shill patterns
  if (botConfig.crypto_shill_patterns && botConfig.crypto_shill_patterns.some(p => authorLower.includes(p.toLowerCase()))) {
    return true;
  }

  // Check learned bots (auto-discovered by optimizer)
  try {
    const learnedPath = path.join(__dirname, 'learned-bots.json');
    if (fs.existsSync(learnedPath)) {
      const learnedBots = JSON.parse(fs.readFileSync(learnedPath, 'utf8'));
      if (learnedBots.some(b => authorLower.includes(b))) {
        return true;
      }
    }
  } catch {}

  return false;
}

function filterTweetsForReply(tweets) {
  const repliedTweets = loadJSON(config.PATHS.replied_tweets);
  const repliedIds = new Set(repliedTweets.map(t => t.tweetId));

  const filtered = tweets.filter(tweet => {
    // ✅ 過濾自己的推文（包含所有 curator 帳號）
    if (tweet.author && (
      tweet.author.includes(process.env.TWITTER_HANDLE || 'your_handle') ||
      tweet.author.includes('@your_handle') ||
      tweet.author.toLowerCase().includes('your_brand') ||
      tweet.author.toLowerCase().includes('irisgo')
    )) {
      log(`Skipping own tweet from @${tweet.author}`, 'INFO');
      return false;
    }

    // ✅ 過濾舊推文（> 48 小時）- 避免回覆過時貼文看起來像 spam
    // author 格式: "Name@handle·Feb 25" 或 "Name@handle·10m" 或 "Name@handle·2h"
    const timeMatch = tweet.author && tweet.author.match(/·(.+)$/);
    if (timeMatch) {
      const timeStr = timeMatch[1].trim();
      const isRelative = /^\d+[mh]$/.test(timeStr); // "10m", "2h"
      if (!isRelative) {
        // 有具體日期（如 "Feb 25", "Mar 1"）代表超過 24 小時
        log(`Skipping old tweet (${timeStr}) from @${tweet.author}`, 'INFO');
        return false;
      }
      // 超過 48 小時（> 48h）也過濾
      const hoursMatch = timeStr.match(/^(\d+)h$/);
      if (hoursMatch && parseInt(hoursMatch[1]) > 48) {
        log(`Skipping tweet older than 48h (${timeStr}) from @${tweet.author}`, 'INFO');
        return false;
      }
    }

    // 🤖 過濾 AI Bot 帳號
    if (isLikelyBot(tweet.author)) {
      log(`[BOT] Skipping likely bot: ${tweet.author}`, 'INFO');
      return false;
    }

    // 已回覆過
    if (repliedIds.has(tweet.tweetId)) {
      return false;
    }

    // 檢查語言（只回覆以英文為主的推文）
    // 排除：中文、日文、韓文、阿拉伯文、泰文、印地文
    // 以及拉丁語系非英文（葡萄牙文、西班牙文等）透過特殊字元檢測
    const hasNonEnglishScript = /[\u4e00-\u9fff\u3040-\u309f\u30a0-\u30ff\uac00-\ud7af\u0600-\u06ff\u0e00-\u0e7f\u0900-\u097f]/.test(tweet.text);
    if (hasNonEnglishScript) {
      return false;
    }
    // 檢查拉丁語系非英文：含大量帶重音/特殊拉丁字元 → 可能是葡萄牙文/西班牙文/法文等
    const latinAccents = (tweet.text.match(/[àáâãäåèéêëìíîïòóôõöùúûüýÿñçßæøåÀÁÂÃÄÅÈÉÊËÌÍÎÏÒÓÔÕÖÙÚÛÜÝŸÑÇ]/g) || []).length;
    const wordCount = tweet.text.split(/\s+/).length;
    if (wordCount > 3 && latinAccents / wordCount > 0.15) {
      return false;
    }
    // 檢查印尼文/馬來文（無重音但有獨特常用詞）
    const indonesianWords = /\b(aku|kamu|yang|tidak|dengan|untuk|anak|langsung|tentang|buka|kelar|wkwk|wkwkwk|haha|hehe|dong|sih|lah|deh|nih|banget|udah|udah|sudah|emang|gimana|mau|bisa|karena|karena|atau|dan juga)\b/i;
    const indonesianMatches = (tweet.text.match(indonesianWords) || []).length;
    if (wordCount > 5 && indonesianMatches >= 2) {
      return false;
    }
    // 檢查西班牙文/葡萄牙文（常見功能詞）
    const spanishPortugueseWords = /\b(parece|texto|sacó|saco|esto|esta|ese|esa|pero|como|para|porque|cuando|donde|aunque|también|tambem|então|entao|assim|muito|mucho|muchos|porque|porqué|qué|cómo|también|tambien)\b/i;
    const spPortMatches = (tweet.text.match(spanishPortugueseWords) || []).length;
    if (wordCount > 5 && spPortMatches >= 2) {
      return false;
    }

    // 檢查垃圾關鍵詞
    const lowerText = tweet.text.toLowerCase();
    if (config.REPLY_FILTERS.exclude_keywords.some(kw => lowerText.includes(kw))) {
      return false;
    }

    return true;
  });

  log(`Filtered to ${filtered.length} tweets worth replying to`);
  return filtered;
}

// ========================================
// 發送回覆
// ========================================

async function replyToTweet(page, tweet, replyText) {
  // 🛡️ Orpheus v3.1 — 不再 puppeteer auto-send。
  // 改 push 到 Discord queue，由 Lman 真人 click intent link 發送。
  // 4/16 @your_brand + 4/23 @your_handle_v1 suspended 後的硬性規則。
  try {
    const tweetUrl = `https://twitter.com/i/status/${tweet.tweetId}`;

    if (config.DRY_RUN) {
      log(`[DRY RUN] Would enqueue reply to @${tweet.author}: "${replyText}"`, 'INFO');
      return true;
    }

    if (!enqueueOrpheusReply) {
      log(`[SKIP] orpheus-enqueue unavailable — refusing to puppeteer-send. Reply for @${tweet.author} dropped.`, 'WARN');
      return false;
    }

    log(`Enqueueing reply to @${tweet.author} → Discord queue...`);
    const result = await enqueueOrpheusReply({
      originalUrl: tweetUrl,
      originalAuthor: tweet.author,
      originalText: tweet.text || '',
      draftReply: replyText,
    });

    log(`✅ Reply enqueued for @${tweet.author} (token=${result.token})`);

    // 記錄已 enqueue（避免 retry 同一條）
    const repliedTweets = loadJSON(config.PATHS.replied_tweets);
    repliedTweets.push({
      tweetId: tweet.tweetId,
      tweetText: tweet.text.substring(0, 100),
      tweetAuthor: tweet.author,
      reply: replyText,
      timestamp: new Date().toISOString(),
      url: tweetUrl,
      enqueuedToken: result.token,
      discordMessageId: result.messageId,
      sendStatus: 'enqueued',  // not 'sent' — 等真人 approve
    });
    saveJSON(config.PATHS.replied_tweets, repliedTweets);

    incrementReplyCount();
    return true;

  } catch (error) {
    log(`Error enqueueing reply: ${error.message}`, 'ERROR');
    return false;
  }
}

// ========================================
// 主函數
// ========================================

async function main() {
  log('=== Twitter Curator Started ===');
  log(`Mode: ${config.DRY_RUN ? 'DRY RUN' : 'LIVE'}`);

  // 🧠 Run optimizer — 自動分析 + 自動修正策略
  // 根據 config.PATHS 判斷資料目錄（Hermes vs Apollo）
  let dynamicOverrides = {};
  try {
    const dataDir = config.PATHS?.posted_tweets
      ? path.dirname(config.PATHS.posted_tweets)
      : path.join(__dirname);
    dynamicOverrides = runOptimizer({
      baseDir: dataDir,
      trackedAccountsPath: config.PATHS?.tracked_accounts
    }) || {};
    if (dynamicOverrides.adjustments && dynamicOverrides.adjustments.length > 0) {
      log(`🧠 Optimizer made ${dynamicOverrides.adjustments.length} adjustments`);
    }
  } catch (err) {
    log(`Optimizer error (non-fatal): ${err.message}`, 'WARN');
  }

  let browser;

  try {
    // 載入 Persona
    let persona = fs.readFileSync(config.PERSONA_FILE, 'utf-8');
    log('Persona loaded successfully');

    // 載入知識庫（如果有配置）
    if (config.PATHS?.knowledge_base) {
      const knowledgeContent = loadKnowledgeBase(config.PATHS.knowledge_base);
      if (knowledgeContent) {
        persona += knowledgeContent;
        log('Knowledge base loaded and appended to persona');
      }
    }

    // 讀取品牌配置（用於品牌帳號 vs 個人帳號模式切換）
    const brandConfig = config.BRAND_MODE === 'brand' ? config.BRAND_CONFIG : null;
    if (brandConfig) {
      log(`🏢 BRAND MODE enabled: ${brandConfig.name} (${brandConfig.handle})`);
    } else {
      log(`👤 PERSONAL MODE: Using ${config.DELEGATE_MODE?.target_account || 'Lman'} voice`);
    }

    // 啟動瀏覽器
    log('Launching browser...');
    const userDataDir = config.USER_DATA_DIR || path.join(__dirname, 'chrome-user-data');

    browser = await puppeteer.launch({
      headless: config.HEADLESS,
      userDataDir: userDataDir,
      args: [
        '--no-sandbox',
        '--disable-setuid-sandbox',
        '--disable-blink-features=AutomationControlled',
      ],
      defaultViewport: {
        width: 1280,
        height: 800
      }
    });

    const page = await browser.newPage();
    await page.setUserAgent('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36');

    // 登入
    const loggedIn = await loginToTwitter(page);
    if (!loggedIn) {
      throw new Error('Failed to login to Twitter');
    }

    // 每日自動抓粉絲數（非阻塞，失敗不影響主流程）
    await updateFollowerCount(page);

    // ========================================
    // 發布 1 則原創推文
    // ========================================

    if (process.env.SKIP_POST === 'true') {
      log('⏸️  SKIP_POST=true — skipping original post phase, replies only');
    } else if (canPost()) {
      log('\n--- Generating original tweet ---');

      // 使用加權主題選擇（如果有 TOPIC_CATEGORIES）
      let topic, topicCategory;
      if (config.TOPIC_CATEGORIES) {
        const result = selectWeightedTopic(config.TOPIC_CATEGORIES);
        topic = result.topic;
        topicCategory = result.category;
      } else {
        topic = selectRandomTopic(config.TOPICS);
        topicCategory = 'uncategorized';
      }
      log(`Selected topic: ${topic}`);

      let tweetText = await generateOriginalTweet(persona, topic, config.GEMINI_API_KEY, brandConfig);

      if (tweetText) {
        // 🛡️ Quality Guards — P0 reputation protection
        const guardResult = runAllGuards(tweetText, {
          postedTweetsPath: config.PATHS.posted_tweets,
          isReply: false,
        });
        if (!guardResult.pass) {
          log(`⚠️ Quality guard REJECTED original tweet: ${guardResult.rejections.join('; ')}`, 'WARN');
          log(`   Rejected text: "${tweetText.substring(0, 100)}..."`, 'WARN');
          tweetText = null;
        } else {
          tweetText = guardResult.text; // may have year normalization applied
        }
      }

      if (tweetText) {
        const posted = await postTweet(page, tweetText);
        if (posted) {
          // Append to analytics log
          const analyticsPath = path.join(path.dirname(config.PATHS.posted_tweets), '../your-system/hermes/analytics-log.json');
          try {
            const lastEntry = loadJSON(config.PATHS.posted_tweets).slice(-1)[0];
            const tweetId = lastEntry?.url?.match(/status\/(\d+)/)?.[1] || '';
            const entries = loadJSON(analyticsPath) || [];
            entries.push({
              tweetId,
              text_snippet: tweetText.slice(0, 80),
              topic_category: topicCategory,
              posted_at: new Date().toISOString()
            });
            // FIFO: keep max 200 entries
            saveJSON(analyticsPath, entries.slice(-200));
            log(`Analytics logged: category=${topicCategory} tweetId=${tweetId}`);
          } catch (e) {
            log(`Analytics log failed (non-fatal): ${e.message}`, 'WARN');
          }
        }
        await randomDelay(config.DELAYS.between_actions, config.DELAYS.between_actions + 3000);
      }
    } else {
      log('Skipping post - daily limit reached');
    }

    // ========================================
    // 回覆 2 則推文 (包含追蹤帳號和興趣導向回覆)
    // ========================================

    if (canReply()) {
      log('\n--- Finding tweets to reply to ---');

      // 決定回覆類型
      const trackedConfig = config.TRACKED_ACCOUNTS;
      const interestConfig = config.INTEREST_ENGAGEMENT;

      // 2026-02-16: 策略再修 — tracked 佔 70%+ 配額
      // 從 maxTrackedPerRound=3 提升，確保高價值帳號主導
      const maxTrackedPerRound = Math.max(dynamicOverrides.maxTrackedPerRound || 6, 4);

      let allTweetsToReply = [];

      // Step 1: ALWAYS 搜尋 tracked accounts（不再隨機）
      if (trackedConfig && trackedConfig.enabled) {
        log('🎯 Searching tracked accounts (ALWAYS priority)...');
        const trackedTweets = await searchTrackedAccountTweets(page);
        const filteredTrackedTweets = filterTweetsForReply(trackedTweets);

        if (filteredTrackedTweets.length > 0) {
          const trackedBatch = filteredTrackedTweets.slice(0, maxTrackedPerRound);
          allTweetsToReply.push(...trackedBatch);
          log(`🎯 Found ${trackedBatch.length} tracked account tweets`);
        } else {
          log('No tracked account tweets found this round');
        }
      }

      // Step 2: 剩餘名額用 interest 或 regular 填滿
      const remainingSlots = config.REPLIES_PER_HOUR - allTweetsToReply.length;

      if (remainingSlots > 0) {
        // 30% 機率嘗試 interest tweets
        const tryInterest = interestConfig && interestConfig.enabled &&
                           Math.random() < 0.3;

        if (tryInterest) {
          const interestTweets = await searchInterestTweets(page);
          const filteredInterest = filterTweetsForReply(interestTweets);
          if (filteredInterest.length > 0) {
            allTweetsToReply.push(filteredInterest[0]);
            log('🎬 Added 1 interest-based reply');
          }
        }

        // 用 regular tweets 填滿
        const finalRemaining = config.REPLIES_PER_HOUR - allTweetsToReply.length;
        if (finalRemaining > 0) {
          const tweets = await searchRelevantTweets(page);
          const worthReplyingTo = filterTweetsForReply(tweets);
          allTweetsToReply.push(...worthReplyingTo.slice(0, finalRemaining));
        }
      }

      log(`Will reply to ${allTweetsToReply.length} tweets`);

      let successCount = 0;
      let skippedCount = 0;
      for (const tweet of allTweetsToReply) {
        const isTracked = tweet.isTrackedAccount || false;
        const isInterest = tweet.isInterestBased || false;
        const emoji = isTracked ? '🎯' : (isInterest ? '🎬' : '💬');
        const label = isTracked ? '(Tracked)' : (isInterest ? '(Interest)' : '');
        log(`\n--- ${emoji} Processing tweet from @${tweet.author} ${label} ---`);
        log(`Tweet: ${tweet.text.substring(0, 100)}...`);

        // 根據推文類型選擇回覆生成器
        let replyText;
        if (isTracked && trackedConfig) {
          replyText = await generateTrackedReply(tweet.text, tweet.author, persona, config.GEMINI_API_KEY, trackedConfig, tweet.trackedCategory, brandConfig);
        } else if (isInterest && interestConfig) {
          // Interest replies 不支援品牌模式（品牌帳號不回覆 anime/entertainment）
          replyText = await generateInterestReply(tweet.text, tweet.author, persona, config.GEMINI_API_KEY, interestConfig);
        } else {
          replyText = await generateReply(tweet.text, tweet.author, persona, config.GEMINI_API_KEY, null, brandConfig);
        }

        // ✅ 驗證回覆內容
        if (!replyText) {
          log(`⚠️  Skipped: Reply generation failed`, 'WARN');
          skippedCount++;
          continue;
        }

        // 🛡️ Quality Guards — P0 reputation protection (replaces old similarity check)
        const replyGuard = runAllGuards(replyText, {
          postedTweetsPath: config.PATHS.replied_tweets || config.PATHS.posted_tweets,
          isReply: true,
          originalTweet: tweet.text,
        });
        if (!replyGuard.pass) {
          log(`⚠️  Skipped: Quality guard rejected reply to @${tweet.author}: ${replyGuard.rejections.join('; ')}`, 'WARN');
          log(`   Rejected reply: "${replyText.substring(0, 100)}..."`, 'WARN');
          skippedCount++;
          continue;
        }
        replyText = replyGuard.text; // may have year normalization

        // ✅ Legacy check: Reply identical to original (kept as extra safety)
        const cleanOriginal = tweet.text.trim().substring(0, 200);
        const cleanReply = replyText.trim().substring(0, 200);
        if (cleanReply === cleanOriginal) {
          log(`⚠️  Skipped: Reply is identical to original tweet`, 'WARN');
          skippedCount++;
          continue;
        }

        // ✅ 發送回覆
        const success = await replyToTweet(page, tweet, replyText);
        if (success) {
          successCount++;
        }

        // 延遲避免被偵測
        await randomDelay(config.DELAYS.between_actions, config.DELAYS.between_actions + 5000);
      }

      log(`\n=== Completed: ${successCount} sent, ${skippedCount} skipped out of ${allTweetsToReply.length} tweets ===`);
    } else {
      log('Skipping replies - daily limit reached');
    }

    const { stats, today } = getDailyStats();
    log(`\n📊 Today's stats: ${stats[today].posts} posts, ${stats[today].replies} replies, ${stats[today].total} total`);

  } catch (error) {
    log(`Main error: ${error.message}`, 'ERROR');
    log(error.stack, 'ERROR');
  } finally {
    if (browser) {
      await browser.close();
      log('Browser closed');
    }
  }
}

// 執行
if (require.main === module) {
  main().catch(error => {
    log(`Unhandled error: ${error.message}`, 'ERROR');
    process.exit(1);
  });
}

module.exports = { main };
