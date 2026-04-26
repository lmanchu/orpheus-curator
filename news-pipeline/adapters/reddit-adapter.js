#!/usr/bin/env node
/**
 * Reddit Adapter - Fetches hot posts from configured subreddits
 *
 * Uses Reddit's public JSON API (no auth required).
 * Outputs unified format compatible with news-pipeline.
 */

const BaseAdapter = require('./base-adapter');
const path = require('path');
const fs = require('fs');

// old.reddit.com still allows unauthenticated JSON access (www.reddit.com blocks it since 2023)
const REDDIT_BASE = 'https://old.reddit.com';
const REDDIT_USER_AGENT = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

class RedditAdapter extends BaseAdapter {
  constructor(config, sourceKey = 'reddit') {
    super({ ...config, name: sourceKey });
    this.subreddits = config.subreddits || [];
    this.keywords = config.keywords || {};
    this.limitPerSub = config.limitPerSub || 15;
    this.minScore = config.minScore || 50;
  }

  /**
   * Fetch hot posts from a single subreddit
   */
  async fetchSubreddit(sub) {
    const url = `${REDDIT_BASE}/r/${sub}/hot.json?limit=${this.limitPerSub}&raw_json=1`;

    try {
      this.log(`Fetching r/${sub}...`);
      const res = await fetch(url, {
        headers: {
          'User-Agent': REDDIT_USER_AGENT,
          'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
          'Accept-Language': 'en-US,en;q=0.9'
        },
        redirect: 'follow',
        signal: AbortSignal.timeout(10000)
      });

      if (!res.ok) {
        this.error(`r/${sub} returned ${res.status}`);
        return [];
      }

      const data = await res.json();
      const posts = (data?.data?.children || [])
        .map(c => c.data)
        .filter(p => !p.stickied && !p.over_18 && p.score >= this.minScore);

      return posts.map(p => ({
        title: p.title,
        url: p.url_overridden_by_dest || `https://www.reddit.com${p.permalink}`,
        permalink: `https://www.reddit.com${p.permalink}`,
        summary: (p.selftext || '').substring(0, 500),
        pubDate: new Date(p.created_utc * 1000).toISOString(),
        source: `Reddit r/${sub}`,
        score: p.score,
        comments: p.num_comments,
        subreddit: sub
      }));
    } catch (err) {
      this.error(`r/${sub} failed:`, err.message);
      return [];
    }
  }

  /**
   * Calculate keyword relevance score
   */
  calculateKeywordScore(article) {
    const text = `${article.title} ${article.summary}`.toLowerCase();
    let score = 0;
    const matchedKeywords = [];

    for (const keyword of (this.keywords.high || [])) {
      if (text.includes(keyword.toLowerCase())) {
        score += 3;
        matchedKeywords.push(keyword);
      }
    }

    for (const keyword of (this.keywords.medium || [])) {
      if (text.includes(keyword.toLowerCase())) {
        score += 2;
        matchedKeywords.push(keyword);
      }
    }

    for (const keyword of (this.keywords.low || [])) {
      if (text.includes(keyword.toLowerCase())) {
        score += 1;
        matchedKeywords.push(keyword);
      }
    }

    // Reddit upvote bonus: high-engagement posts get a boost
    if (article.score >= 500) score += 2;
    else if (article.score >= 200) score += 1;

    // Comments bonus: active discussion = more interesting
    if (article.comments >= 100) score += 1;

    return { score, matchedKeywords };
  }

  /**
   * Transform to unified format
   */
  transform(article, scoring) {
    return this.createItem({
      id: this.generateId(article.permalink || article.url),
      title: article.title,
      url: article.url,
      summary: article.summary || `${article.score} upvotes, ${article.comments} comments on r/${article.subreddit}`,
      source: article.source,
      sourceType: 'reddit',
      published: article.pubDate,
      keywordScore: scoring.score
    });
  }

  /**
   * Generate consistent ID from URL
   */
  generateId(url) {
    const hash = url.split('').reduce((acc, char) => {
      return ((acc << 5) - acc) + char.charCodeAt(0);
    }, 0);
    return `reddit_${Math.abs(hash).toString(36)}`;
  }

  /**
   * Main fetch function
   */
  async fetch() {
    if (!this.enabled) {
      this.log('Adapter disabled, skipping');
      return [];
    }

    this.log(`Starting Reddit fetch (${this.subreddits.length} subreddits)...`);

    const allPosts = [];

    for (const sub of this.subreddits) {
      const posts = await this.fetchSubreddit(sub);
      allPosts.push(...posts);

      // Reddit rate limit: 1 req/sec for unauthenticated
      await new Promise(r => setTimeout(r, 1200));
    }

    this.log(`Fetched ${allPosts.length} posts (min score: ${this.minScore})`);

    // Score and sort
    const scored = allPosts.map(article => {
      const scoring = this.calculateKeywordScore(article);
      return { article, scoring };
    });

    scored.sort((a, b) => b.scoring.score - a.scoring.score);

    const results = scored.slice(0, 15).map(({ article, scoring }) =>
      this.transform(article, scoring)
    );

    this.log(`Returning ${results.length} top-scoring Reddit posts`);
    return results;
  }
}

// CLI mode
if (require.main === module) {
  const sourcesPath = path.join(__dirname, '..', 'sources.json');
  const sources = JSON.parse(fs.readFileSync(sourcesPath, 'utf8'));
  const config = sources.sources.reddit;

  if (!config) {
    console.error('No reddit config found in sources.json');
    process.exit(1);
  }

  const adapter = new RedditAdapter(config, 'reddit');
  adapter.fetch()
    .then(results => {
      console.log(`\n=== Reddit Adapter: ${results.length} results ===`);
      results.forEach(r => console.log(`  [${r.keywordScore}] ${r.title.substring(0, 80)}`));
    })
    .catch(console.error);
}

module.exports = RedditAdapter;
