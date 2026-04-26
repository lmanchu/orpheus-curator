#!/usr/bin/env node
/**
 * Hacker News Adapter - Fetches top stories via Firebase API
 *
 * Richer than hnrss.org RSS: includes points, comment counts, and author.
 * Uses official HN API: https://github.com/HackerNewsAPI/API
 */

const BaseAdapter = require('./base-adapter');
const path = require('path');
const fs = require('fs');

const HN_API = 'https://hacker-news.firebaseio.com/v0';

class HNAdapter extends BaseAdapter {
  constructor(config, sourceKey = 'hackernews') {
    super({ ...config, name: sourceKey });
    this.keywords = config.keywords || {};
    this.storyTypes = config.storyTypes || ['top'];
    this.limitPerType = config.limitPerType || 30;
    this.minPoints = config.minPoints || 50;
  }

  /**
   * Fetch story IDs for a given type (top, best, new)
   */
  async fetchStoryIds(type = 'top') {
    const url = `${HN_API}/${type}stories.json`;
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(10000) });
      if (!res.ok) return [];
      const ids = await res.json();
      return ids.slice(0, this.limitPerType);
    } catch (err) {
      this.error(`Failed to fetch ${type}stories:`, err.message);
      return [];
    }
  }

  /**
   * Fetch a single story's details
   */
  async fetchStory(id) {
    const url = `${HN_API}/item/${id}.json`;
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(5000) });
      if (!res.ok) return null;
      return await res.json();
    } catch (err) {
      return null;
    }
  }

  /**
   * Batch fetch stories with concurrency control
   */
  async fetchStoriesBatch(ids, concurrency = 5) {
    const stories = [];

    for (let i = 0; i < ids.length; i += concurrency) {
      const batch = ids.slice(i, i + concurrency);
      const results = await Promise.all(batch.map(id => this.fetchStory(id)));
      stories.push(...results.filter(Boolean));

      // Small delay between batches
      if (i + concurrency < ids.length) {
        await new Promise(r => setTimeout(r, 200));
      }
    }

    return stories;
  }

  /**
   * Calculate keyword relevance score
   */
  calculateKeywordScore(story) {
    const text = `${story.title} ${story.text || ''}`.toLowerCase();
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

    // HN points bonus
    if (story.score >= 500) score += 3;
    else if (story.score >= 200) score += 2;
    else if (story.score >= 100) score += 1;

    // Active discussion bonus
    const comments = story.descendants || 0;
    if (comments >= 200) score += 2;
    else if (comments >= 50) score += 1;

    return { score, matchedKeywords };
  }

  /**
   * Transform to unified format
   */
  transform(story, scoring) {
    const hnUrl = `https://news.ycombinator.com/item?id=${story.id}`;
    return this.createItem({
      id: `hn_${story.id}`,
      title: story.title,
      url: story.url || hnUrl,
      summary: story.text
        ? story.text.replace(/<[^>]+>/g, '').substring(0, 500)
        : `${story.score} points, ${story.descendants || 0} comments on HN`,
      source: 'Hacker News',
      sourceType: 'hackernews',
      published: new Date(story.time * 1000).toISOString(),
      keywordScore: scoring.score
    });
  }

  /**
   * Main fetch function
   */
  async fetch() {
    if (!this.enabled) {
      this.log('Adapter disabled, skipping');
      return [];
    }

    this.log(`Starting HN fetch (types: ${this.storyTypes.join(', ')})...`);

    // Collect story IDs from all types, dedup
    const allIds = new Set();
    for (const type of this.storyTypes) {
      const ids = await this.fetchStoryIds(type);
      ids.forEach(id => allIds.add(id));
    }

    this.log(`Found ${allIds.size} unique story IDs`);

    // Fetch story details
    const stories = await this.fetchStoriesBatch([...allIds]);

    // Filter by type (only 'story', skip 'job', 'poll') and min points
    const filtered = stories.filter(s =>
      s.type === 'story' && !s.dead && !s.deleted && (s.score || 0) >= this.minPoints
    );

    this.log(`${filtered.length} stories after filtering (min ${this.minPoints} points)`);

    // Score and sort
    const scored = filtered.map(story => {
      const scoring = this.calculateKeywordScore(story);
      return { story, scoring };
    });

    scored.sort((a, b) => b.scoring.score - a.scoring.score);

    const results = scored.slice(0, 15).map(({ story, scoring }) =>
      this.transform(story, scoring)
    );

    this.log(`Returning ${results.length} top-scoring HN stories`);
    return results;
  }
}

// CLI mode
if (require.main === module) {
  const sourcesPath = path.join(__dirname, '..', 'sources.json');
  const sources = JSON.parse(fs.readFileSync(sourcesPath, 'utf8'));
  const config = sources.sources.hackernews;

  if (!config) {
    console.error('No hackernews config found in sources.json');
    process.exit(1);
  }

  const adapter = new HNAdapter(config, 'hackernews');
  adapter.fetch()
    .then(results => {
      console.log(`\n=== HN Adapter: ${results.length} results ===`);
      results.forEach(r => console.log(`  [${r.keywordScore}] ${r.title.substring(0, 80)}`));
    })
    .catch(console.error);
}

module.exports = HNAdapter;
