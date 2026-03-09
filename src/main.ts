import { Actor, log } from 'apify';
import * as cheerio from 'cheerio';
import Sentiment from 'sentiment';
import type {
    ActorInput,
    ArticleResult,
    EntityResult,
    FeedItem,
    QuerySummary,
    RunSummary,
    SentimentResult,
    SourceBreakdown,
    TimeSeriesEntry,
    TopEntity,
    TrendingTopic,
} from './types.js';

await Actor.init();

const startTime = Date.now();

// ─── Input normalization ───────────────────────────────────────────────────────

const rawInput = await Actor.getInput<Partial<ActorInput>>() ?? {};

const input: ActorInput = {
    query: rawInput.query ?? 'technology news',
    queries: rawInput.queries ?? [],
    sources: rawInput.sources ?? ['google_news', 'bing_news'],
    maxArticlesPerQuery: Math.min(Math.max(rawInput.maxArticlesPerQuery ?? 50, 1), 500),
    language: rawInput.language ?? 'en',
    country: rawInput.country ?? 'US',
    dateRange: rawInput.dateRange ?? '7d',
    sentimentModel: rawInput.sentimentModel ?? 'afinn',
    extractEntities: rawInput.extractEntities ?? true,
    extractTopics: rawInput.extractTopics ?? true,
    includeArticleText: rawInput.includeArticleText ?? false,
    minArticleLength: Math.min(Math.max(rawInput.minArticleLength ?? 100, 0), 5000),
    groupBySource: rawInput.groupBySource ?? true,
    groupByDate: rawInput.groupByDate ?? true,
    proxyConfiguration: rawInput.proxyConfiguration ?? { useApifyProxy: true },
};

// Build the full list of queries
const allQueries: string[] = [];
if (input.query.trim()) allQueries.push(input.query.trim());
for (const q of input.queries) {
    if (q.trim() && !allQueries.includes(q.trim())) allQueries.push(q.trim());
}
if (allQueries.length === 0) {
    log.error('No valid query provided. Exiting.');
    await Actor.exit();
}

log.info('News Sentiment Analyzer starting', {
    queries: allQueries,
    sources: input.sources,
    maxArticlesPerQuery: input.maxArticlesPerQuery,
    dateRange: input.dateRange,
    sentimentModel: input.sentimentModel,
});

// ─── Sentiment analyzer instance ──────────────────────────────────────────────

const sentimentAnalyzer = new Sentiment();

// ─── Date range helpers ────────────────────────────────────────────────────────

function dateRangeToMs(range: string): number {
    const map: Record<string, number> = {
        '1d': 1 * 24 * 60 * 60 * 1000,
        '3d': 3 * 24 * 60 * 60 * 1000,
        '7d': 7 * 24 * 60 * 60 * 1000,
        '14d': 14 * 24 * 60 * 60 * 1000,
        '30d': 30 * 24 * 60 * 60 * 1000,
        '90d': 90 * 24 * 60 * 60 * 1000,
    };
    return map[range] ?? map['7d'];
}

const cutoffMs = dateRangeToMs(input.dateRange);
const cutoffDate = new Date(Date.now() - cutoffMs);

// ─── URL helpers ───────────────────────────────────────────────────────────────

function extractDomain(url: string): string {
    try {
        const parsed = new URL(url);
        return parsed.hostname.replace(/^www\./, '');
    } catch {
        return '';
    }
}

function normalizeUrl(url: string): string {
    try {
        const parsed = new URL(url);
        // Strip common tracking params
        const trackingParams = [
            'utm_source', 'utm_medium', 'utm_campaign', 'utm_content', 'utm_term',
            'ref', 'source', 'fbclid', 'gclid', 'msclkid',
        ];
        for (const p of trackingParams) parsed.searchParams.delete(p);
        parsed.hash = '';
        // Remove trailing slash
        return parsed.toString().replace(/\/$/, '');
    } catch {
        return url;
    }
}

function isHomepage(url: string): boolean {
    try {
        const parsed = new URL(url);
        return parsed.pathname === '/' || parsed.pathname === '';
    } catch {
        return false;
    }
}

// ─── Feed fetching ─────────────────────────────────────────────────────────────

async function fetchWithRetry(url: string, maxRetries = 3): Promise<Response | null> {
    let delayMs = 1000;
    for (let attempt = 0; attempt < maxRetries; attempt++) {
        try {
            const resp = await fetch(url, {
                headers: {
                    'User-Agent': 'Mozilla/5.0 (compatible; NewsSentimentBot/1.0)',
                    'Accept': 'application/rss+xml, application/xml, text/xml, text/html, */*',
                },
                signal: AbortSignal.timeout(10000),
                redirect: 'follow',
            });
            if (resp.ok) return resp;
            if (resp.status === 429 || resp.status >= 500) {
                log.warning(`HTTP ${resp.status} from ${url} — retrying in ${delayMs}ms`);
                await new Promise(r => setTimeout(r, delayMs));
                delayMs = Math.min(delayMs * 2, 30000);
            } else {
                log.warning(`HTTP ${resp.status} from ${url} — not retrying`);
                return null;
            }
        } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            log.warning(`Fetch error for ${url}: ${msg} — attempt ${attempt + 1}/${maxRetries}`);
            if (attempt < maxRetries - 1) {
                await new Promise(r => setTimeout(r, delayMs));
                delayMs = Math.min(delayMs * 2, 30000);
            }
        }
    }
    return null;
}

function buildFeedUrl(source: string, query: string): string | null {
    const encodedQuery = encodeURIComponent(query);
    const lang = input.language;
    const country = input.country;

    switch (source) {
        case 'google_news':
            return `https://news.google.com/rss/search?q=${encodedQuery}&hl=${lang}-${country}&gl=${country}&ceid=${country}:${lang}`;
        case 'bing_news':
            return `https://www.bing.com/news/search?q=${encodedQuery}&format=rss&setlang=${lang}&cc=${country}`;
        case 'yahoo_news':
            return `https://news.search.yahoo.com/rss?p=${encodedQuery}&lang=${lang}`;
        case 'reuters':
            // Reuters search RSS
            return `https://feeds.reuters.com/reuters/topNews`;
        case 'associated_press':
            // AP top news RSS
            return `https://feeds.apnews.com/rss/topnews`;
        default:
            log.warning(`Unknown source: ${source}`);
            return null;
    }
}

function parsePubDate(dateStr: string | null | undefined): string | null {
    if (!dateStr) return null;
    const cleaned = dateStr.trim();
    // Try ISO 8601
    let d = new Date(cleaned);
    if (!isNaN(d.getTime())) return d.toISOString();
    // Try RFC 2822
    const rfc2822 = cleaned.replace(/\s+/g, ' ');
    d = new Date(rfc2822);
    if (!isNaN(d.getTime())) return d.toISOString();
    return null;
}

async function fetchFeedItems(source: string, query: string): Promise<FeedItem[]> {
    const feedUrl = buildFeedUrl(source, query);
    if (!feedUrl) return [];

    const resp = await fetchWithRetry(feedUrl);
    if (!resp) {
        log.warning(`SOURCE_UNAVAILABLE: ${source} for query "${query}"`);
        return [];
    }

    const text = await resp.text();
    const $ = cheerio.load(text, { xmlMode: true });
    const items = $('item');

    if (items.length === 0) {
        log.debug(`No items found in ${source} feed for query "${query}"`);
        return [];
    }

    const results: FeedItem[] = [];

    items.each((_, el) => {
        const item = $(el);
        const title = item.find('title').text().trim() || '';
        const rawLink = item.find('link').text().trim() || item.find('link').attr('href') || '';
        const descHtml = item.find('description').text().trim() || '';
        const pubDateStr = item.find('pubDate').text().trim() || item.find('dc\\:date').text().trim() || null;
        const sourceEl = item.find('source');

        // Extract image from description HTML
        let imageUrl: string | null = null;
        let snippet = '';
        if (descHtml) {
            const desc$ = cheerio.load(descHtml, { xml: false });
            const img = desc$('img');
            if (img.length > 0) {
                imageUrl = img.attr('src') || null;
            }
            snippet = desc$.text().trim().substring(0, 300);
        }

        // Clean title (remove " - Source" suffix from Google News)
        let cleanTitle = title;
        let sourceName = sourceEl.text().trim() || '';
        const titleMatch = title.match(/^(.+?)\s+-\s+([^-]+)$/);
        if (titleMatch) {
            cleanTitle = titleMatch[1].trim();
            if (!sourceName) sourceName = titleMatch[2].trim();
        }
        if (!sourceName) sourceName = extractDomain(rawLink);

        if (!cleanTitle || !rawLink) return;

        results.push({
            title: cleanTitle,
            url: rawLink,
            source: sourceName || source,
            sourceDomain: extractDomain(rawLink),
            publishedAt: parsePubDate(pubDateStr),
            snippet,
            imageUrl,
        });
    });

    return results;
}

// ─── Article content fetching ──────────────────────────────────────────────────

const ARTICLE_CONTENT_SELECTORS = [
    'article', '[itemprop="articleBody"]', '.article-body', '.post-content',
    '.entry-content', '.story-body', '.article-content', '.content-body',
    '.main-content', 'main p',
];

const NOISE_SELECTORS = [
    'nav', 'header', 'footer', 'aside', '.sidebar', '.ad', '.advertisement',
    '.related', '.comments', '.social', '.share', '.newsletter', '.popup',
    '.cookie', '.banner', '.promo', 'script', 'style', 'noscript',
    '[class*="ad-"]', '[class*="ads-"]', '[id*="sidebar"]', '[id*="footer"]',
    '[class*="related"]', '[class*="newsletter"]',
];

function extractArticleText($: cheerio.CheerioAPI): string {
    // Remove noise elements
    for (const sel of NOISE_SELECTORS) {
        $(sel).remove();
    }

    // Try content selectors in order
    for (const sel of ARTICLE_CONTENT_SELECTORS) {
        const el = $(sel).first();
        if (el.length > 0) {
            const text = el.text().replace(/\s+/g, ' ').trim();
            if (text.length > 100) return text;
        }
    }

    // Fallback: body text
    return $('body').text().replace(/\s+/g, ' ').trim();
}

function detectPaywall($: cheerio.CheerioAPI, text: string): boolean {
    const paywallSelectors = [
        '.paywall', '.subscription-required', '.premium-content',
        '#paywall', '[class*="paywall"]', '[class*="subscribe"]',
    ];
    for (const sel of paywallSelectors) {
        if ($(sel).length > 0) return true;
    }
    const paywallPhrases = [
        'subscribe to read', 'subscription required', 'members only',
        'sign in to read', 'create a free account', 'premium article',
    ];
    const lower = text.toLowerCase();
    for (const phrase of paywallPhrases) {
        if (lower.includes(phrase) && text.length < 500) return true;
    }
    return false;
}

async function fetchArticleContent(url: string): Promise<{ text: string; imageUrl: string | null; isPaywall: boolean; error: string | null }> {
    const resp = await fetchWithRetry(url, 2);
    if (!resp) {
        return { text: '', imageUrl: null, isPaywall: false, error: 'ARTICLE_FETCH_FAILED' };
    }

    // Check for homepage redirect
    if (resp.url && isHomepage(resp.url) && !isHomepage(url)) {
        return { text: '', imageUrl: null, isPaywall: false, error: 'REDIRECT_TO_HOMEPAGE' };
    }

    const html = await resp.text();
    const $ = cheerio.load(html);

    // Extract OG image
    const imageUrl = $('meta[property="og:image"]').attr('content') ||
                     $('meta[name="twitter:image"]').attr('content') || null;

    const text = extractArticleText($);
    const isPaywall = detectPaywall($, text);

    return { text, imageUrl, isPaywall, error: null };
}

// ─── Sentiment analysis ────────────────────────────────────────────────────────

function analyzeSentiment(text: string): SentimentResult {
    // Truncate very long articles
    const truncated = text.length > 25000 ? text.substring(0, 25000) : text;

    const result = sentimentAnalyzer.analyze(truncated);
    const wordCount = truncated.split(/\s+/).length;
    const sentimentWordCount = Math.abs(result.comparative) > 0 ? result.tokens.length : 0;

    // Normalize score to -1..1 range
    // AFINN scores are typically in -5 to 5 range per comparative
    const rawScore = Math.max(-1, Math.min(1, result.comparative / 2));

    // Magnitude: absolute strength of sentiment
    const magnitude = Math.min(1, Math.abs(result.score) / Math.max(wordCount * 0.1, 1));

    // Confidence: ratio of sentiment-bearing tokens to total tokens
    const confidence = Math.min(1, sentimentWordCount / Math.max(wordCount * 0.05, 1));

    let label: 'positive' | 'negative' | 'neutral';
    if (rawScore >= 0.25) label = 'positive';
    else if (rawScore <= -0.25) label = 'negative';
    else label = 'neutral';

    return {
        score: parseFloat(rawScore.toFixed(4)),
        magnitude: parseFloat(Math.min(1, magnitude).toFixed(4)),
        label,
        confidence: parseFloat(Math.min(1, Math.max(0, confidence)).toFixed(4)),
    };
}

// ─── Entity extraction ─────────────────────────────────────────────────────────

// Lightweight named entity recognition using heuristics
// Looks for capitalized word sequences (proper nouns) in text
function extractEntities(text: string, articleSentimentScore: number): EntityResult[] {
    const entityMap = new Map<string, { count: number; sentimentScores: number[] }>();

    // Match sequences of 1-3 capitalized words (basic NER heuristic)
    const matches = text.matchAll(/\b([A-Z][a-z]+(?:\s+[A-Z][a-z]+){0,2})\b/g);

    // Common stopwords to exclude
    const stopwords = new Set([
        'The', 'This', 'That', 'These', 'Those', 'They', 'Their', 'There',
        'Here', 'When', 'Where', 'Which', 'What', 'Who', 'How', 'Why',
        'But', 'And', 'For', 'Not', 'Has', 'Have', 'Had', 'Was', 'Were',
        'Will', 'Would', 'Could', 'Should', 'May', 'Might', 'Must',
        'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday',
        'January', 'February', 'March', 'April', 'May', 'June',
        'July', 'August', 'September', 'October', 'November', 'December',
        'New', 'Old', 'Big', 'Small', 'More', 'Less', 'Most', 'Some', 'Many',
        'According', 'Said', 'Says', 'Told', 'After', 'Before', 'During',
        'Read', 'More', 'Also', 'However', 'First', 'Last', 'Next', 'Previous',
    ]);

    for (const match of matches) {
        const entity = match[1].trim();
        if (entity.length < 3) continue;
        // Skip single common words
        if (stopwords.has(entity)) continue;
        // Skip numbers that got capitalized somehow
        if (/^\d+$/.test(entity)) continue;

        const existing = entityMap.get(entity);
        if (existing) {
            existing.count++;
            existing.sentimentScores.push(articleSentimentScore);
        } else {
            entityMap.set(entity, { count: 1, sentimentScores: [articleSentimentScore] });
        }
    }

    // Filter to entities mentioned at least once and build results
    const results: EntityResult[] = [];
    for (const [text_entity, data] of entityMap.entries()) {
        if (data.count < 1) continue;
        const avgSentiment = data.sentimentScores.reduce((a, b) => a + b, 0) / data.sentimentScores.length;
        results.push({
            text: text_entity,
            type: guessEntityType(text_entity),
            count: data.count,
            sentimentScore: parseFloat(avgSentiment.toFixed(4)),
        });
    }

    // Sort by count descending, return top 20
    return results.sort((a, b) => b.count - a.count).slice(0, 20);
}

const KNOWN_ORGS = new Set([
    'Apple', 'Google', 'Microsoft', 'Amazon', 'Meta', 'Tesla', 'Twitter', 'OpenAI',
    'Netflix', 'Nvidia', 'Intel', 'Samsung', 'IBM', 'Oracle', 'Adobe', 'Salesforce',
    'Spotify', 'Uber', 'Lyft', 'Airbnb', 'SpaceX', 'NASA', 'FBI', 'CIA', 'SEC',
    'Fed', 'Congress', 'Senate', 'Pentagon', 'WHO', 'CDC', 'FDA', 'UN', 'NATO',
]);

const LOCATION_SUFFIXES = new Set([
    'City', 'County', 'State', 'Province', 'District', 'Region', 'Island',
    'Bay', 'Lake', 'River', 'Mountain', 'Valley', 'Park', 'Street', 'Avenue',
]);

function guessEntityType(entity: string): EntityResult['type'] {
    const words = entity.split(' ');
    const lastWord = words[words.length - 1];

    // Known organization
    if (KNOWN_ORGS.has(words[0])) return 'organization';
    // Location suffix
    if (LOCATION_SUFFIXES.has(lastWord)) return 'location';
    // Inc., Corp., Ltd., LLC often follow org names (won't be captured but helps pattern)
    if (entity.endsWith('Inc') || entity.endsWith('Corp') || entity.endsWith('Ltd')) return 'organization';
    // Two words are more likely a person name
    if (words.length === 2) return 'person';
    // Three words: could be location or person
    if (words.length === 3) return 'location';
    return 'organization';
}

// ─── Topic extraction ──────────────────────────────────────────────────────────

// Extract key noun phrases / recurring terms as topics
function extractTopics(text: string): string[] {
    // Extract significant words (longer than 4 chars, not stopwords)
    const stopwords = new Set([
        'about', 'after', 'again', 'also', 'another', 'because', 'been',
        'before', 'being', 'between', 'both', 'came', 'come', 'could',
        'does', 'done', 'each', 'else', 'even', 'every', 'from', 'gave',
        'gets', 'give', 'goes', 'gone', 'good', 'have', 'here', 'high',
        'into', 'just', 'know', 'last', 'like', 'look', 'made', 'make',
        'many', 'more', 'most', 'much', 'must', 'news', 'next', 'only',
        'other', 'over', 'part', 'said', 'same', 'says', 'seen', 'some',
        'still', 'such', 'take', 'than', 'that', 'their', 'them', 'then',
        'there', 'they', 'this', 'those', 'through', 'time', 'told', 'took',
        'very', 'want', 'were', 'what', 'when', 'where', 'which', 'while',
        'will', 'with', 'would', 'year', 'your',
    ]);

    const words = text.toLowerCase()
        .replace(/[^a-z\s]/g, ' ')
        .split(/\s+/)
        .filter(w => w.length > 4 && !stopwords.has(w));

    // Count word frequency
    const freq = new Map<string, number>();
    for (const w of words) {
        freq.set(w, (freq.get(w) ?? 0) + 1);
    }

    // Return top 10 most frequent words as topics
    return Array.from(freq.entries())
        .filter(([, count]) => count >= 2)
        .sort(([, a], [, b]) => b - a)
        .slice(0, 10)
        .map(([word]) => word);
}

// ─── Main processing ───────────────────────────────────────────────────────────

let totalScraped = 0;
let totalAnalyzed = 0;
let totalSkipped = 0;
let totalErrors = 0;

const querySummaries: QuerySummary[] = [];
const allArticles: ArticleResult[] = [];

const seenUrls = new Set<string>();

for (const query of allQueries) {
    log.info(`Processing query: "${query}"`);

    const feedItems: FeedItem[] = [];

    for (const source of input.sources) {
        const items = await fetchFeedItems(source, query);
        log.info(`Fetched ${items.length} items from ${source} for "${query}"`);
        feedItems.push(...items);
    }

    totalScraped += feedItems.length;

    // Deduplicate by normalized URL
    const dedupedItems: FeedItem[] = [];
    for (const item of feedItems) {
        const normalized = normalizeUrl(item.url);
        if (!seenUrls.has(normalized)) {
            seenUrls.add(normalized);
            dedupedItems.push(item);
        }
    }

    log.info(`After dedup: ${dedupedItems.length} unique articles for "${query}"`);

    // Filter by date range
    const dateFilteredItems = dedupedItems.filter(item => {
        if (!item.publishedAt) return true; // include if date unknown
        const pub = new Date(item.publishedAt);
        return pub >= cutoffDate;
    });

    log.info(`After date filter: ${dateFilteredItems.length} articles for "${query}"`);

    // Limit to maxArticlesPerQuery
    const limitedItems = dateFilteredItems.slice(0, input.maxArticlesPerQuery);

    const queryArticles: ArticleResult[] = [];

    for (const feedItem of limitedItems) {
        const errors: string[] = [];
        const scrapedAt = new Date().toISOString();
        let articleText = '';
        let imageUrl = feedItem.imageUrl;
        let sentiment: SentimentResult | null = null;
        let entities: EntityResult[] = [];
        let topics: string[] = [];

        // Fetch full article content
        log.debug(`Fetching article: ${feedItem.url}`);
        const { text, imageUrl: fetchedImage, isPaywall, error } = await fetchArticleContent(feedItem.url);

        let usingFallbackText = false;
        if (error) {
            errors.push(error);
            totalErrors++;
            // Fallback: use title + snippet for analysis when full text unavailable
            articleText = `${feedItem.title}. ${feedItem.snippet || ''}`;
            usingFallbackText = true;
        } else {
            if (fetchedImage) imageUrl = fetchedImage;

            if (isPaywall) {
                errors.push('PAYWALL_DETECTED');
                // Analyze available text (snippet + title) at lower confidence
                articleText = `${feedItem.title}. ${feedItem.snippet}`;
                usingFallbackText = true;
            } else {
                articleText = text;
            }
        }

        // If fetched text is empty/near-empty, fall back to title+snippet
        if (!usingFallbackText && articleText.trim().length < 20) {
            const fallback = `${feedItem.title}. ${feedItem.snippet || ''}`.trim();
            if (fallback.length > articleText.trim().length) {
                articleText = fallback;
                usingFallbackText = true;
                if (!errors.includes('ARTICLE_FETCH_FAILED')) {
                    errors.push('ARTICLE_TEXT_EMPTY');
                }
            }
        }

        const effectiveText = articleText.trim();
        const articleLength = effectiveText.length;

        // Check minimum length (skip for fallback text — we already know full text is unavailable)
        if (!usingFallbackText && articleLength < input.minArticleLength) {
            errors.push('ARTICLE_TOO_SHORT');
            totalSkipped++;

            const result: ArticleResult = {
                query,
                title: feedItem.title,
                url: feedItem.url,
                source: feedItem.source,
                sourceDomain: feedItem.sourceDomain,
                publishedAt: feedItem.publishedAt,
                scrapedAt,
                sentiment: null,
                entities: [],
                topics: [],
                articleLength,
                articleText: null,
                articleSnippet: feedItem.snippet,
                imageUrl,
                errors,
            };

            await Actor.pushData(result);
            queryArticles.push(result);
            continue;
        }

        // Run sentiment analysis
        try {
            sentiment = analyzeSentiment(effectiveText);
        } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            log.warning(`NLP_PROCESSING_ERROR for ${feedItem.url}: ${msg}`);
            errors.push('NLP_PROCESSING_ERROR');
            totalErrors++;
        }

        // Extract entities if enabled
        if (input.extractEntities && sentiment) {
            try {
                entities = extractEntities(effectiveText, sentiment.score);
            } catch {
                // Non-fatal
            }
        }

        // Extract topics if enabled
        if (input.extractTopics) {
            try {
                topics = extractTopics(effectiveText);
            } catch {
                // Non-fatal
            }
        }

        const result: ArticleResult = {
            query,
            title: feedItem.title,
            url: feedItem.url,
            source: feedItem.source,
            sourceDomain: feedItem.sourceDomain,
            publishedAt: feedItem.publishedAt,
            scrapedAt,
            sentiment,
            entities,
            topics,
            articleLength,
            articleText: input.includeArticleText ? effectiveText : null,
            articleSnippet: feedItem.snippet || effectiveText.substring(0, 300),
            imageUrl,
            errors,
        };

        await Actor.pushData(result);

        // PPE charge for successfully analyzed articles
        if (sentiment) {
            try {
                await Actor.charge({ eventName: 'article-analyzed', count: 1 });
            } catch (chargeErr) {
                const msg = chargeErr instanceof Error ? chargeErr.message : String(chargeErr);
                log.debug(`Charge skipped (PPE not configured): ${msg}`);
            }
            totalAnalyzed++;
        }

        queryArticles.push(result);
        allArticles.push(result);
        result; // already pushed

        // Small delay to be polite
        await new Promise(r => setTimeout(r, 200));
    }

    // Build per-query summary
    const analyzed = queryArticles.filter(a => a.sentiment !== null);
    const positiveCount = analyzed.filter(a => a.sentiment?.label === 'positive').length;
    const negativeCount = analyzed.filter(a => a.sentiment?.label === 'negative').length;
    const neutralCount = analyzed.filter(a => a.sentiment?.label === 'neutral').length;
    const avgScore = analyzed.length > 0
        ? analyzed.reduce((sum, a) => sum + (a.sentiment?.score ?? 0), 0) / analyzed.length
        : 0;

    let aggLabel: 'positive' | 'negative' | 'neutral';
    if (avgScore >= 0.25) aggLabel = 'positive';
    else if (avgScore <= -0.25) aggLabel = 'negative';
    else aggLabel = 'neutral';

    querySummaries.push({
        query,
        articleCount: queryArticles.length,
        aggregateSentiment: {
            score: parseFloat(avgScore.toFixed(4)),
            label: aggLabel,
            positiveCount,
            negativeCount,
            neutralCount,
        },
    });
}

// ─── Build run summary ─────────────────────────────────────────────────────────

// Source breakdown
const sourceMap = new Map<string, { count: number; scores: number[] }>();
for (const article of allArticles) {
    if (!article.sentiment) continue;
    const s = article.source;
    const existing = sourceMap.get(s);
    if (existing) {
        existing.count++;
        existing.scores.push(article.sentiment.score);
    } else {
        sourceMap.set(s, { count: 1, scores: [article.sentiment.score] });
    }
}
const sourceBreakdown: SourceBreakdown[] = [];
for (const [source, data] of sourceMap.entries()) {
    const avg = data.scores.reduce((a, b) => a + b, 0) / data.scores.length;
    sourceBreakdown.push({
        source,
        articleCount: data.count,
        averageSentiment: parseFloat(avg.toFixed(4)),
    });
}
sourceBreakdown.sort((a, b) => b.articleCount - a.articleCount);

// Time series
const dateMap = new Map<string, { count: number; scores: number[] }>();
for (const article of allArticles) {
    if (!article.sentiment || !article.publishedAt) continue;
    const date = article.publishedAt.substring(0, 10); // YYYY-MM-DD
    const existing = dateMap.get(date);
    if (existing) {
        existing.count++;
        existing.scores.push(article.sentiment.score);
    } else {
        dateMap.set(date, { count: 1, scores: [article.sentiment.score] });
    }
}
const timeSeries: TimeSeriesEntry[] = [];
for (const [date, data] of dateMap.entries()) {
    const avg = data.scores.reduce((a, b) => a + b, 0) / data.scores.length;
    timeSeries.push({
        date,
        articleCount: data.count,
        averageSentiment: parseFloat(avg.toFixed(4)),
    });
}
timeSeries.sort((a, b) => a.date.localeCompare(b.date));

// Trending topics
const topicMap = new Map<string, { count: number; scores: number[] }>();
for (const article of allArticles) {
    if (!article.sentiment) continue;
    for (const topic of article.topics) {
        const existing = topicMap.get(topic);
        if (existing) {
            existing.count++;
            existing.scores.push(article.sentiment.score);
        } else {
            topicMap.set(topic, { count: 1, scores: [article.sentiment.score] });
        }
    }
}
const trendingTopics: TrendingTopic[] = [];
for (const [topic, data] of topicMap.entries()) {
    const avg = data.scores.reduce((a, b) => a + b, 0) / data.scores.length;
    trendingTopics.push({
        topic,
        count: data.count,
        averageSentiment: parseFloat(avg.toFixed(4)),
    });
}
trendingTopics.sort((a, b) => b.count - a.count);
const topTrending = trendingTopics.slice(0, 20);

// Top entities across all articles
const globalEntityMap = new Map<string, { type: string; totalMentions: number; scores: number[] }>();
for (const article of allArticles) {
    if (!article.sentiment) continue;
    for (const entity of article.entities) {
        const existing = globalEntityMap.get(entity.text);
        if (existing) {
            existing.totalMentions += entity.count;
            existing.scores.push(article.sentiment.score);
        } else {
            globalEntityMap.set(entity.text, {
                type: entity.type,
                totalMentions: entity.count,
                scores: [article.sentiment.score],
            });
        }
    }
}
const topEntities: TopEntity[] = [];
for (const [text_entity, data] of globalEntityMap.entries()) {
    const avg = data.scores.reduce((a, b) => a + b, 0) / data.scores.length;
    topEntities.push({
        text: text_entity,
        type: data.type,
        totalMentions: data.totalMentions,
        averageSentiment: parseFloat(avg.toFixed(4)),
    });
}
topEntities.sort((a, b) => b.totalMentions - a.totalMentions);
const topEntitiesSliced = topEntities.slice(0, 25);

const durationMs = Date.now() - startTime;

const summary: RunSummary = {
    totalArticlesScraped: totalScraped,
    totalArticlesAnalyzed: totalAnalyzed,
    totalArticlesSkipped: totalSkipped,
    totalErrors,
    queries: querySummaries,
    sourceBreakdown: input.groupBySource ? sourceBreakdown : [],
    timeSeries: input.groupByDate ? timeSeries : [],
    trendingTopics: topTrending,
    topEntities: topEntitiesSliced,
    durationMs,
};

// Save summary to KV store
await Actor.setValue('OUTPUT', JSON.stringify(summary), { contentType: 'application/json; charset=utf-8' });

log.info('News Sentiment Analyzer complete', {
    totalArticlesScraped: summary.totalArticlesScraped,
    totalArticlesAnalyzed: summary.totalArticlesAnalyzed,
    totalArticlesSkipped: summary.totalArticlesSkipped,
    totalErrors: summary.totalErrors,
    durationMs: summary.durationMs,
});

await Actor.exit();
