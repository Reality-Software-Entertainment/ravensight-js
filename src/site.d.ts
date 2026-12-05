// Website analytics: `import { createSiteTracker } from 'ravensight/site'`
// (website code only) or from 'ravensight' (the same tracker beside the game
// client). A website key, no player identity, no free-form data.

/** Browser website mode uses a site key, without a game/player identity. */
export interface SiteTrackerOptions {
  key: string;
  apiUrl?: string;
  consent?: 'opt_in' | 'opt_out';
  heatmaps?: boolean;
  /** Extra bounded engagement summaries consume one event each. Off by default. */
  engagement?: boolean;
  /** Disable automatic initial/history pageviews when a router calls pageView(). */
  autoPageviews?: boolean;
  /** Explicit registered signup/checkout outcomes only. No page, DOM or attribution capture. */
  outcomesOnly?: boolean;
  excludedPaths?: string[];
  /** Ask the collector for a signed page token when a page loads and attach it to page views (default true). The server bills a page view only when its token was held at least a second. */
  pageToken?: boolean;
  storage?: { getItem(key: string): string | null; setItem(key: string, value: string): void; removeItem(key: string): void };
  fetch?: typeof fetch;
}

export interface SiteAttributionTouch {
  landingPage: string;
  referrer: string;
  campaign: Partial<Record<'utm_source' | 'utm_medium' | 'utm_campaign' | 'utm_content' | 'utm_term' | 'utm_id' | 'utm_source_platform' | 'gclid' | 'gbraid' | 'wbraid' | 'fbclid' | 'msclkid' | 'ttclid' | 'rs_link', string>>;
}

/** Registered events track() accepts with properties: every registered name except the outcomes. */
export type SiteTrackEvent = Exclude<SitePublicEvent, SiteOutcomeEvent>;
/** The properties track() accepts for a registered event: its own and the common ones. */
export type SiteEventProperties<N extends SiteTrackEvent> = SiteEventPropertyMap[N] & SiteCommonProperties;
/** The properties trackOutcome() accepts: the outcome's own only. */
export type SiteOutcomeProperties<N extends SiteOutcomeEvent> = SiteEventPropertyMap[N];

export declare class SiteTracker {
  constructor(options: SiteTrackerOptions);
  readonly paused: boolean;
  /**
   * A registered event with its registered properties. The runtime check stays: a value outside its
   * registered range still throws a TypeError.
   */
  track<N extends SiteTrackEvent>(name: N, properties?: SiteEventProperties<N>): boolean;
  /**
   * Any other machine event name (a letter, then up to 79 letters, digits, `_`, `.` or `-`), with no
   * properties: properties are allowed only on registered events.
   */
  track<N extends string>(name: N & (N extends SiteOutcomeEvent ? never : unknown)): boolean;
  trackOutcome<N extends SiteOutcomeEvent>(name: N, properties?: SiteOutcomeProperties<N>): boolean;
  getAttribution(): { first: SiteAttributionTouch; last: SiteAttributionTouch } | null;
  pageView(): boolean;
  grantConsent(): boolean;
  optOut(): void;
  reset(): boolean;
  resume(): boolean;
  flush(options?: { keepalive?: boolean }): Promise<boolean>;
  destroy(): void;
}
export declare function createSiteTracker(options: SiteTrackerOptions): SiteTracker;

// BEGIN GENERATED website events: node scripts/site-types.mjs
// From the public events contract, version 4. Edit the registry, never this block.

/** Every registered website event name. */
export type SitePublicEvent =
  | 'signup_form_viewed'
  | 'signup_failed'
  | 'checkout_failed'
  | 'navigation_click'
  | 'game_link_click'
  | 'external_link_click'
  | 'promotion_action'
  | 'content_filter_change'
  | 'content_link_click'
  | 'form_submit_attempt'
  | 'form_submit_success'
  | 'form_submit_failure'
  | 'page_not_found'
  | 'diagnostic'
  | 'website_error'
  | 'landing_page_viewed'
  | 'landing_cta_clicked'
  | 'landing_faq_opened'
  | 'landing_section_viewed'
  | 'download'
  | 'outbound_click'
  | 'press_kit_action'
  | 'trailer_played'
  | 'wishlist_clicked';

/** Outcomes only a tracker made with `outcomesOnly: true` records, through trackOutcome(). */
export type SiteOutcomeEvent = 'signup_form_viewed' | 'signup_failed' | 'checkout_failed';

/** Properties any registered event sent with track() may carry. */
export interface SiteCommonProperties {
  surface?: 'marketing' | 'website' | 'docs' | 'blog';
  landing_page?: string;
  landing_version?: string;
}

/** Each registered event's own properties. All are optional. */
export interface SiteEventPropertyMap {
  signup_form_viewed: {};
  signup_failed: {
    code?: 'email_unconfirmed' | 'invalid_input' | 'email_in_use' | 'rate_limited' | 'network' | 'unavailable' | 'unknown';
  };
  checkout_failed: {
    plan?: 'monthly' | 'annual';
    code?: 'billing_disabled' | 'billing_misconfigured' | 'already_subscribed' | 'invalid_plan' | 'rate_limited' | 'network' | 'unavailable' | 'unknown';
  };
  navigation_click: {
    location?: 'header' | 'footer' | 'body' | 'hero' | 'sidebar' | 'inline' | 'bottom' | 'nav';
    route?: string;
  };
  game_link_click: {
    catalog_id?: string;
    action?: 'play' | 'learn_more' | 'catalog' | 'store' | 'website';
    destination?: 'apple' | 'google_play' | 'steam' | 'game_site';
  };
  external_link_click: {
    destination?: string;
    location?: 'header' | 'footer' | 'body' | 'hero' | 'sidebar' | 'inline' | 'bottom' | 'nav';
  };
  promotion_action: {
    action?: 'dismiss' | 'open';
  };
  content_filter_change: {
    section?: 'games' | 'shop' | 'play' | 'accordion';
    value?: string;
  };
  content_link_click: {
    content_id?: string;
    section?: 'blog' | 'news' | 'press' | 'play';
    action?: 'open' | 'cta';
  };
  form_submit_attempt: {
    form?: 'newsletter' | 'contact' | 'careers' | 'support';
  };
  form_submit_success: {
    form?: 'newsletter' | 'contact' | 'careers' | 'support';
  };
  form_submit_failure: {
    form?: 'newsletter' | 'contact' | 'careers' | 'support';
    error_code?: 'rejected' | 'network' | 'validation' | 'unavailable';
  };
  page_not_found: {
    route?: 'not_found';
    referrer?: 'internal' | 'external' | 'none';
  };
  diagnostic: {
    error_code?: 'type_error' | 'range_error' | 'syntax_error' | 'reference_error' | 'network' | 'unknown';
    component?: 'runtime' | 'promise' | 'auth' | 'form';
  };
  website_error: {
    fingerprint?: string;
    error_code?: 'type_error' | 'range_error' | 'syntax_error' | 'reference_error' | 'network' | 'unknown';
    component?: 'runtime' | 'promise' | 'auth' | 'form';
  };
  landing_page_viewed: {};
  landing_cta_clicked: {
    cta_location?: string;
    destination?: string;
  };
  landing_faq_opened: {
    question_number?: number;
  };
  landing_section_viewed: {
    section?: string;
  };
  download: {
    catalog_id?: string;
    destination?: string;
  };
  outbound_click: {
    destination?: string;
    location?: 'header' | 'footer' | 'body' | 'hero' | 'sidebar' | 'inline' | 'bottom' | 'nav';
  };
  press_kit_action: {
    action?: 'view' | 'download' | 'copy';
    asset?: 'press_kit' | 'fact_sheet' | 'logo' | 'screenshot' | 'key_art' | 'trailer' | 'other';
    location?: 'header' | 'footer' | 'body' | 'hero' | 'sidebar' | 'inline' | 'bottom' | 'nav';
  };
  trailer_played: {
    trailer_id?: string;
    location?: 'header' | 'footer' | 'body' | 'hero' | 'sidebar' | 'inline' | 'bottom' | 'nav';
    autoplay?: boolean;
  };
  wishlist_clicked: {
    store?: string;
    location?: 'header' | 'footer' | 'body' | 'hero' | 'sidebar' | 'inline' | 'bottom' | 'nav';
    catalog_id?: string;
  };
}
// END GENERATED website events
