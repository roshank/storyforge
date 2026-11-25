// Netlify Function serving the cloud engine at /api/cloud/*.
// Required environment variables (scope: Functions):
//   ANTHROPIC_API_KEY    your Claude API key (mark as secret)
//   STORYFORGE_PASSCODE  family passcode; cloud mode stays locked without it
// Optional: STORYFORGE_DAILY_LIMIT (default 50), STORYFORGE_CLOUD_MODEL, STORYFORGE_CLOUD_EFFORT
import type { Config } from '@netlify/functions';
import { getStore } from '@netlify/blobs';
import Anthropic from '@anthropic-ai/sdk';
import { createCloudApi } from '../../lib/cloud-api.js';

let client: Anthropic | null = null;

// Daily cap: one small, write-once blob per story, counted by listing the day's
// prefix. No read-modify-write, so concurrent requests can't corrupt it (they can
// overshoot the cap by a request or two, which is fine here).
const usage = {
  async count(day: string) {
    const store = getStore({ name: 'storyforge-usage', consistency: 'strong' });
    const { blobs } = await store.list({ prefix: `${day}/` });
    return blobs.length;
  },
  async record(day: string) {
    const store = getStore({ name: 'storyforge-usage', consistency: 'strong' });
    await store.set(`${day}/${crypto.randomUUID()}`, '1', { onlyIfNew: true });
  },
};

const handle = createCloudApi({
  getClient: () => (client ??= new Anthropic({ apiKey: Netlify.env.get('ANTHROPIC_API_KEY') })),
  env: (name: string) => Netlify.env.get(name),
  usage,
  requirePasscode: true,
});

export default (req: Request) => handle(req);

export const config: Config = {
  path: '/api/cloud/*',
  // Burst guard per visitor on top of the passcode and daily cap.
  rateLimit: { action: 'rate_limit', aggregateBy: ['ip', 'domain'], windowSize: 60, windowLimit: 30 },
};
