import { createHash } from 'node:crypto';
import path from 'node:path';
import { config } from '../config';

/** A short stable id for a lead that is the same on every device (row ids are not): screenshot names, unsubscribe tokens. */
export const leadToken = (dedupeKey: string) => createHash('sha1').update(dedupeKey).digest('hex').slice(0, 12);

/** Sample website pictures for call-list businesses (see modules/mockup.ts). Local to this device, like the screenshots. */
export const mockupDir = () => path.join(path.dirname(path.resolve(config.DB_PATH)), 'mockups');
export const mockupPath = (lead: { dedupe_key: string }) => path.join(mockupDir(), `${leadToken(lead.dedupe_key)}.jpg`);

export const screenshotDir = () => path.join(path.dirname(path.resolve(config.DB_PATH)), 'screens');

/** Where the audit saves what the site looks like on a phone: the evidence shown beside the draft, offered in the email and attached to the reply by hand. */
export const screenshotPath = (lead: { dedupe_key: string }) => path.join(screenshotDir(), `${leadToken(lead.dedupe_key)}.jpg`);
