// The cloud engine's HTTP API, written against web Request/Response so the same
// code runs in the local Node server and in a Netlify Function.
//
// Prompts are built here from the shared module, so the endpoint can't be used
// as a general-purpose Claude proxy. A family passcode and a daily story cap
// keep a public deployment from spending someone's credits.

import { createHash, timingSafeEqual } from 'node:crypto';
import Anthropic from '@anthropic-ai/sdk';
import {
  STORY_SYSTEM, buildStoryPrompt, TITLE_SYSTEM, buildTitlePrompt, buildTranslatePrompt,
  SCENE_SYSTEM, buildScenePrompt, SCENE_SCHEMA, normalizeScene, LANGUAGES,
} from '../public/js/shared/prompts.js';

export const PASSCODE_HEADER = 'x-storyforge-passcode';

/** In-memory usage counter for the local server. */
export function memoryUsage() {
  const days = new Map();
  return {
    async count(day) { return days.get(day) ?? 0; },
    async record(day) { days.set(day, (days.get(day) ?? 0) + 1); },
  };
}

const today = () => new Date().toISOString().slice(0, 10);

function sameSecret(a, b) {
  const ha = createHash('sha256').update(String(a)).digest();
  const hb = createHash('sha256').update(String(b)).digest();
  return timingSafeEqual(ha, hb);
}

function describeError(err) {
  if (err instanceof Anthropic.AuthenticationError) return 'Cloud engine: invalid or missing API key (set ANTHROPIC_API_KEY).';
  if (err instanceof Anthropic.RateLimitError) return 'Cloud engine: rate limited, try again shortly.';
  if (err instanceof Anthropic.APIError) return `Cloud engine error ${err.status ?? ''}: ${err.message}`;
  if (/credential|api key|apiKey|authToken/i.test(String(err?.message))) return 'Cloud engine: no API key configured (set ANTHROPIC_API_KEY).';
  return `Cloud engine: ${err?.message ?? err}`;
}

const json = (status, obj) => new Response(JSON.stringify(obj), {
  status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
});
const clip = (s) => String(s ?? '').slice(0, 12_000);

/**
 * @param {object} opts
 * @param {() => Anthropic} opts.getClient
 * @param {(name: string) => string | undefined} opts.env
 * @param {{count(day: string): Promise<number>, record(day: string): Promise<void>}} opts.usage
 * @param {boolean} [opts.requirePasscode] refuse cloud calls when no passcode is configured
 */
export function createCloudApi({ getClient, env, usage, requirePasscode = false }) {
  const model = env('STORYFORGE_CLOUD_MODEL') || 'claude-opus-5-5';
  const effort = env('STORYFORGE_CLOUD_EFFORT') || 'low';
  const passcode = env('STORYFORGE_PASSCODE') || '';
  const dailyLimit = Number(env('STORYFORGE_DAILY_LIMIT') || 50);

  const baseParams = (system, maxTokens) => ({
    model,
    max_tokens: maxTokens,
    system,
    output_config: { effort },
    // Re-run on a fallback model if a safety classifier declines.
    betas: ['server-side-fallback-2026-07-01'],
    fallbacks: 'default',
  });

  function authorized(request) {
    if (!passcode) return !requirePasscode;
    const given = request.headers.get(PASSCODE_HEADER);
    return given != null && sameSecret(given.trim(), passcode);
  }

  /** NDJSON: {"t":"..."} lines, then {"done":true,...} or {"error":"..."}. */
  function streamText(params) {
    const enc = new TextEncoder();
    const body = new ReadableStream({
      async start(controller) {
        const send = (o) => controller.enqueue(enc.encode(JSON.stringify(o) + '\n'));
        try {
          const stream = getClient().beta.messages.stream(params);
          for await (const event of stream) {
            if (event.type === 'content_block_delta' && event.delta.type === 'text_delta') send({ t: event.delta.text });
          }
          const msg = await stream.finalMessage();
          if (msg.stop_reason === 'refusal') send({ error: 'The cloud model declined this story idea. Try a different one!' });
          else send({ done: true, model: msg.model, usage: msg.usage });
        } catch (err) {
          send({ error: describeError(err) });
        }
        controller.close();
      },
    });
    return new Response(body, { headers: { 'content-type': 'application/x-ndjson', 'cache-control': 'no-store' } });
  }

  return async function handle(request) {
    const { pathname } = new URL(request.url);

    if (pathname === '/api/cloud/status' && request.method === 'GET') {
      const ok = authorized(request);
      return json(200, {
        model,
        effort,
        configured: Boolean(env('ANTHROPIC_API_KEY') || env('ANTHROPIC_AUTH_TOKEN') || env('ANTHROPIC_PROFILE')),
        passcodeRequired: Boolean(passcode) || requirePasscode,
        authorized: ok,
        dailyLimit,
        usedToday: ok ? await usage.count(today()).catch(() => null) : null,
      });
    }
    if (request.method !== 'POST') return json(405, { error: 'POST only' });
    if (!authorized(request)) {
      await new Promise((r) => setTimeout(r, 400)); // slow down guessing
      return json(401, {
        error: passcode ? 'Wrong or missing family passcode. Enter it in Settings.' : 'Cloud engine is locked: set STORYFORGE_PASSCODE on the server.',
        needPasscode: true,
      });
    }

    let body;
    try {
      const text = await request.text();
      if (text.length > 64_000) return json(413, { error: 'Request too large' });
      body = JSON.parse(text || '{}');
    } catch {
      return json(400, { error: 'Bad JSON' });
    }

    switch (pathname) {
      case '/api/cloud/story': {
        const day = today();
        if ((await usage.count(day)) >= dailyLimit) {
          return json(429, { error: `That's all the cloud stories for today (${dailyLimit}). On-device stories still work, and the limit resets at midnight UTC.` });
        }
        await usage.record(day);
        return streamText({
          ...baseParams(STORY_SYSTEM, 4000),
          messages: [{ role: 'user', content: buildStoryPrompt(body) }],
        });
      }
      case '/api/cloud/title':
        return streamText({
          ...baseParams(TITLE_SYSTEM, 200),
          messages: [{ role: 'user', content: buildTitlePrompt(clip(body.story)) }],
        });
      case '/api/cloud/translate':
        if (!LANGUAGES.some((l) => l.code === body.target)) return json(400, { error: 'Unsupported language' });
        return streamText({
          ...baseParams('You are a careful translator of children\'s stories.', 6000),
          messages: [{ role: 'user', content: buildTranslatePrompt(clip(body.story), body.target) }],
        });
      case '/api/cloud/scene': {
        const story = clip(body.story);
        try {
          const msg = await getClient().beta.messages.create({
            ...baseParams(SCENE_SYSTEM, 2000),
            output_config: { effort, format: { type: 'json_schema', schema: SCENE_SCHEMA } },
            messages: [{ role: 'user', content: buildScenePrompt(story) }],
          });
          if (msg.stop_reason === 'refusal') return json(200, { scene: normalizeScene(null, story) });
          const text = msg.content.filter((b) => b.type === 'text').map((b) => b.text).join('');
          return json(200, { scene: normalizeScene(text, story) });
        } catch (err) {
          return json(502, { error: describeError(err) });
        }
      }
      default:
        return json(404, { error: 'Not found' });
    }
  };
}
