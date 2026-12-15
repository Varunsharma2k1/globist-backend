/**
 * One Claude call per region: web search for what's happening right now and
 * the events coming up, answered as JSON (see newsPrompt). Runs only in the
 * scheduled job, never on a user request.
 *
 * Returns { text, urls, usage }: the model's final text and every URL the
 * search actually returned, so newsParse can drop any item whose source the
 * model didn't really read.
 */
const Anthropic = require('@anthropic-ai/sdk');
const env = require('../../../config/env');

const MAX_SEARCHES = 6; // hard cost cap per region per run
const MAX_CONTINUES = 3; // pause_turn resumes before giving up

let client = null;
const getClient = () => {
  if (!client) client = new Anthropic({ apiKey: env.hubNews.apiKey, timeout: 5 * 60 * 1000 });
  return client;
};

const searchTool = (regionName) => ({
  type: 'web_search_20260209',
  name: 'web_search',
  max_uses: MAX_SEARCHES,
  user_location: {
    type: 'approximate',
    ...(regionName ? { region: regionName } : {}),
    country: 'IN',
    timezone: 'Asia/Kolkata',
  },
});

/** URLs from web_search_tool_result blocks (an error result is an object, not a list). */
function searchedUrls(content) {
  const urls = new Set();
  for (const block of content) {
    if (block.type === 'web_search_tool_result' && Array.isArray(block.content)) {
      for (const r of block.content) if (r.url) urls.add(r.url);
    }
  }
  return urls;
}

const finalText = (content) =>
  content
    .filter((b) => b.type === 'text')
    .map((b) => b.text)
    .join('');

class NewsRefusedError extends Error {}

async function askClaude({ system, prompt, regionName, model }) {
  const messages = [{ role: 'user', content: prompt }];
  const urls = new Set();
  const usage = { input: 0, output: 0, searches: 0 };
  for (let turn = 0; turn <= MAX_CONTINUES; turn++) {
    const res = await getClient().beta.messages.create({
      model: model || env.hubNews.model,
      max_tokens: 16000,
      system,
      messages,
      tools: [searchTool(regionName)],
      output_config: { effort: 'medium' },
      // A policy decline on the main model is retried server-side on a fallback.
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default',
    });
    usage.input += res.usage?.input_tokens || 0;
    usage.output += res.usage?.output_tokens || 0;
    usage.searches += res.usage?.server_tool_use?.web_search_requests || 0;
    for (const u of searchedUrls(res.content)) urls.add(u);

    if (res.stop_reason === 'refusal') throw new NewsRefusedError('declined');
    if (res.stop_reason === 'pause_turn') {
      // Server-side search loop hit its limit: send the turn back to resume.
      messages.push({ role: 'assistant', content: res.content });
      continue;
    }
    return { text: finalText(res.content), urls, usage, truncated: res.stop_reason === 'max_tokens' };
  }
  throw new Error('search did not finish');
}

module.exports = { askClaude, NewsRefusedError, Anthropic };
