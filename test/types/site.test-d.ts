// Compile-time checks for the website event types. `npm run typecheck`
// compiles this file; every @ts-expect-error line must be an error, and every
// other line must compile. Resolved through the package's own exports.
import { createSiteTracker, SiteTracker } from 'ravensight/site';
import type { SitePublicEvent, SiteEventProperties, SiteOutcomeEvent } from 'ravensight/site';
import Ravensight, { createSiteTracker as fromMain } from 'ravensight';

const site: SiteTracker = createSiteTracker({ key: 'gt_site_example_key_123456' });

// Registered events with their registered properties.
site.track('landing_section_viewed', { section: 'hero' });
site.track('press_kit_action', { action: 'download', asset: 'logo', location: 'body' });
site.track('trailer_played', { trailer_id: 'launch', autoplay: true, landing_page: 'launch', surface: 'website' });
site.track('wishlist_clicked', { store: 'pc_store', location: 'hero', catalog_id: '42' });
site.track('landing_page_viewed', { surface: 'marketing' });
site.track('landing_page_viewed');
// A first-party company event is an ordinary unregistered name here.
site.track('pricing_viewed');

// A bare machine name stays allowed for any string, as at runtime.
site.track('wishlist_click');
const dynamic: string = 'menu_opened';
site.track(dynamic);

// @ts-expect-error an unregistered property on a registered event
site.track('landing_section_viewed', { email: 'x' });
// @ts-expect-error a value outside the registered enum
site.track('press_kit_action', { action: 'print' });
// @ts-expect-error the company-only product property is not public
site.track('landing_page_viewed', { product: 'ravensight' });
// @ts-expect-error a first-party company event carries no properties here
site.track('cta_dashboard_clicked', { section: 'hero' });
// @ts-expect-error a wrong value type
site.track('landing_faq_opened', { question_number: '3' });
// @ts-expect-error properties on an unregistered event
site.track('wishlist_click', { section: 'hero' });
// @ts-expect-error properties with a name only known as a string
site.track(dynamic, { section: 'hero' });
// @ts-expect-error a property on an event that has none of its own
site.track('landing_page_viewed', { section: 'hero' });
// @ts-expect-error an outcome goes through trackOutcome on an outcome-only tracker
site.track('signup_failed');

const outcomes = createSiteTracker({ key: 'gt_site_example_key_123456', outcomesOnly: true });
outcomes.trackOutcome('signup_failed', { code: 'network' });
outcomes.trackOutcome('checkout_failed', { plan: 'annual', code: 'unknown' });
outcomes.trackOutcome('signup_form_viewed');
// @ts-expect-error outcomes carry no common properties
outcomes.trackOutcome('signup_failed', { surface: 'website' });
// @ts-expect-error not an outcome
outcomes.trackOutcome('landing_page_viewed');

const name: SitePublicEvent = 'download';
const outcome: SiteOutcomeEvent = 'checkout_failed';
const props: SiteEventProperties<'download'> = { catalog_id: '12', destination: 'store' };
void name; void outcome; void props;

// The main entry exports the same tracker beside the game client.
fromMain({ key: 'gt_site_example_key_123456' }).track('download', { catalog_id: '7' });
void Ravensight;
