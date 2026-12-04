// Compile-time checks for the website event types. `npm run typecheck`
// compiles this file; every @ts-expect-error line must be an error, and every
// other line must compile. Resolved through the package's own exports.
import { createSiteTracker, SiteTracker } from 'ravensight/site';
import type { SitePublicEvent, SiteEventProperties, SiteOutcomeEvent } from 'ravensight/site';
import Ravensight, { createSiteTracker as fromMain } from 'ravensight';

const site: SiteTracker = createSiteTracker({ key: 'gt_site_example_key_123456' });

// Registered events with their registered properties.
site.track('cta_dashboard_clicked', { section: 'hero' });
site.track('ad_cta_clicked', { placement: 'hero', picked: true, locked: false });
site.track('landing_stage_selected', { stage: 'build', stage_number: 2, product: 'ravensight' });
site.track('pricing_viewed', { surface: 'marketing' });
site.track('pricing_viewed');

// A bare machine name stays allowed for any string, as at runtime.
site.track('wishlist_click');
const dynamic: string = 'menu_opened';
site.track(dynamic);

// @ts-expect-error an unregistered property on a registered event
site.track('cta_dashboard_clicked', { email: 'x' });
// @ts-expect-error a value outside the registered enum
site.track('ad_cta_clicked', { placement: 'banner' });
// @ts-expect-error a wrong value type
site.track('landing_faq_opened', { question_number: '3' });
// @ts-expect-error properties on an unregistered event
site.track('wishlist_click', { section: 'hero' });
// @ts-expect-error properties with a name only known as a string
site.track(dynamic, { section: 'hero' });
// @ts-expect-error a property on an event that has none of its own
site.track('pricing_viewed', { section: 'hero' });
// @ts-expect-error an outcome goes through trackOutcome on an outcome-only tracker
site.track('signup_failed');

const outcomes = createSiteTracker({ key: 'gt_site_example_key_123456', outcomesOnly: true });
outcomes.trackOutcome('signup_failed', { code: 'network' });
outcomes.trackOutcome('checkout_failed', { plan: 'annual', code: 'unknown' });
outcomes.trackOutcome('signup_form_viewed');
// @ts-expect-error outcomes carry no common properties
outcomes.trackOutcome('signup_failed', { product: 'ravensight' });
// @ts-expect-error not an outcome
outcomes.trackOutcome('pricing_viewed');

const name: SitePublicEvent = 'download';
const outcome: SiteOutcomeEvent = 'checkout_failed';
const props: SiteEventProperties<'download'> = { catalog_id: '12', destination: 'store' };
void name; void outcome; void props;

// The main entry exports the same tracker beside the game client.
fromMain({ key: 'gt_site_example_key_123456' }).track('download', { catalog_id: '7' });
void Ravensight;
