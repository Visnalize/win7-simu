// Entry point for the "Add notification" workflow. Reads the rendered issue form from the
// environment, translates its English text, and rewrites news/feed.json.
//
// Usage: ISSUE_BODY=... node .github/scripts/add-notification.mjs

import { appendFile, readFile, writeFile } from "node:fs/promises";
import {
  LOCALES,
  SOURCE_LOCALE,
  buildEntry,
  maskLinks,
  parseIssueForm,
  unmaskLinks,
  updateFeed,
} from "./notification.mjs";

const FEED_PATH = process.env.FEED_PATH ?? "news/feed.json";
const MODEL = "claude-opus-5";

const TRANSLATOR_BRIEF = `You translate short in-app notifications for Win7 Simu, a Windows 7 simulator.
Keep the tone plain and friendly, and keep it short — this text is shown in a small notification panel.
Keep markdown syntax, every URL, product names and version numbers exactly as they are.
Translate only the words a reader sees.`;

/** Translate with Claude. One request covers every locale, which keeps the wording consistent. */
async function translateWithClaude(text) {
  const { default: Anthropic } = await import("@anthropic-ai/sdk");
  const client = new Anthropic();

  const localeStrings = { type: "object", additionalProperties: false, properties: {}, required: [] };
  for (const { key } of LOCALES) {
    localeStrings.properties[key] = { type: "string" };
    localeStrings.required.push(key);
  }
  const schema = {
    type: "object",
    additionalProperties: false,
    properties: Object.fromEntries(Object.keys(text).map((name) => [name, structuredClone(localeStrings)])),
    required: Object.keys(text),
  };

  const response = await client.messages.create({
    model: MODEL,
    max_tokens: 16000,
    system: TRANSLATOR_BRIEF,
    messages: [
      {
        role: "user",
        content: `Translate each field of this notification into every locale of the schema. "button", if present, is a short button label.\n\n${JSON.stringify(text, null, 2)}`,
      },
    ],
    output_config: { format: { type: "json_schema", schema } },
  });

  if (response.stop_reason === "refusal") throw new Error("Claude declined to translate this notification.");

  const reply = response.content.find((block) => block.type === "text");
  if (!reply) throw new Error("Claude returned no text to parse.");
  return JSON.parse(reply.text);
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function translateLine(line, locale) {
  const url =
    "https://translate.googleapis.com/translate_a/single?client=gtx&dt=t&sl=en" +
    `&tl=${encodeURIComponent(locale)}&q=${encodeURIComponent(line)}`;

  for (let attempt = 1; ; attempt++) {
    const response = await fetch(url);
    if (response.ok) {
      const [segments] = await response.json();
      return segments.map(([translated]) => translated).join("");
    }
    if (attempt === 3) throw new Error(`Translating into ${locale} failed with HTTP ${response.status}.`);
    await wait(attempt * 1000);
  }
}

/**
 * Translate with the keyless Google endpoint. It takes one short request at a time, so the text is
 * sent line by line — that keeps every request small and leaves list markers and blank lines in place.
 */
async function translateWithGoogle(text) {
  const out = {};

  for (const [name, value] of Object.entries(text)) {
    const { masked, urls } = maskLinks(value);
    out[name] = {};

    for (const { key, translate } of LOCALES) {
      const lines = [];
      for (const line of masked.split("\n")) {
        lines.push(line.trim() ? unmaskLinks(await translateLine(line, translate), urls) : line);
        await wait(200);
      }
      out[name][key] = lines.join("\n");
    }
  }

  return out;
}

async function translate(text) {
  if (!process.env.ANTHROPIC_API_KEY) return { via: "Google Translate", translated: await translateWithGoogle(text) };
  try {
    return { via: `Claude (${MODEL})`, translated: await translateWithClaude(text) };
  } catch (error) {
    console.warn(`Claude translation failed (${error.message}), falling back to Google Translate.`);
    return { via: "Google Translate", translated: await translateWithGoogle(text) };
  }
}

async function report(name, value) {
  if (process.env.GITHUB_OUTPUT) await appendFile(process.env.GITHUB_OUTPUT, `${name}=${value}\n`);
}

const entry = buildEntry(parseIssueForm(process.env.ISSUE_BODY));
const localized = { title: entry.title, body: entry.body, ...(entry.action && { button: entry.action.label }) };
const source = Object.fromEntries(Object.entries(localized).map(([name, value]) => [name, value[SOURCE_LOCALE]]));
const { via, translated } = await translate(source);

for (const [name, value] of Object.entries(localized)) Object.assign(value, translated[name]);

const feed = JSON.parse(await readFile(FEED_PATH, "utf8"));
await writeFile(FEED_PATH, `${JSON.stringify(updateFeed(feed, entry), null, 2)}\n`);

await report("id", entry.id);
await report("translator", via);
console.log(`Added "${entry.id}" to ${FEED_PATH}, translated with ${via}.`);
