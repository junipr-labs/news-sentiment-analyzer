export interface ActorInput {
    query: string;
    queries: string[];
    sources: string[];
    maxArticlesPerQuery: number;
    language: string;
    country: string;
    dateRange: string;
    sentimentModel: 'afinn' | 'pattern';
    extractEntities: boolean;
    extractTopics: boolean;
    includeArticleText: boolean;
    minArticleLength: number;
    groupBySource: boolean;
    groupByDate: boolean;
    proxyConfiguration: Record<string, unknown>;
}

export interface SentimentResult {
    score: number;       // -1 to 1
    magnitude: number;   // 0 to 1
    label: 'positive' | 'negative' | 'neutral';
    confidence: number;  // 0 to 1
}

export interface EntityResult {
    text: string;
    type: 'person' | 'organization' | 'location' | 'product' | 'event' | 'other';
    count: number;
    sentimentScore: number;
}

export interface ArticleResult {
    query: string;
    title: string;
    url: string;
    source: string;
    sourceDomain: string;
    publishedAt: string | null;
    scrapedAt: string;
    sentiment: SentimentResult | null;
    entities: EntityResult[];
    topics: string[];
    articleLength: number;
    articleText: string | null;
    articleSnippet: string;
    imageUrl: string | null;
    errors: string[];
}

export interface QuerySummary {
    query: string;
    articleCount: number;
    aggregateSentiment: {
        score: number;
        label: 'positive' | 'negative' | 'neutral';
        positiveCount: number;
        negativeCount: number;
        neutralCount: number;
    };
}

export interface SourceBreakdown {
    source: string;
    articleCount: number;
    averageSentiment: number;
}

export interface TimeSeriesEntry {
    date: string;
    articleCount: number;
    averageSentiment: number;
}

export interface TrendingTopic {
    topic: string;
    count: number;
    averageSentiment: number;
}

export interface TopEntity {
    text: string;
    type: string;
    totalMentions: number;
    averageSentiment: number;
}

export interface RunSummary {
    totalArticlesScraped: number;
    totalArticlesAnalyzed: number;
    totalArticlesSkipped: number;
    totalErrors: number;
    queries: QuerySummary[];
    sourceBreakdown: SourceBreakdown[];
    timeSeries: TimeSeriesEntry[];
    trendingTopics: TrendingTopic[];
    topEntities: TopEntity[];
    durationMs: number;
}

export interface FeedItem {
    title: string;
    url: string;
    source: string;
    sourceDomain: string;
    publishedAt: string | null;
    snippet: string;
    imageUrl: string | null;
}
