import assert from "node:assert/strict";
import test from "node:test";

import {
  buildTrendRadarWebhookPayload,
  buildTrendRadarPrompt,
  generateTrendRadarReport,
  normalizeTrendDigest,
  selectTrendCandidates,
  trendEvidenceFingerprint,
} from "./trend-radar.mjs";

function item(title, score, url = `https://example.com/${title}`) {
  return { title, relevanceScore: score, url, source: "Example", summary: `${title} summary` };
}

test("selectTrendCandidates bounds each topic and deduplicates URLs", () => {
  const candidates = selectTrendCandidates([
    { topic: "AI", items: [item("a", 9), item("b", 8), item("c", 7)] },
    { topic: "Media", items: [item("duplicate", 10, "https://example.com/a"), item("d", 6)] },
  ], { maxCandidates: 10, maxPerTopic: 2 });

  assert.deepEqual(candidates.map((entry) => entry.title), ["a", "b", "d"]);
});

test("fingerprint is stable across candidate ordering", () => {
  const first = [
    { topic: "AI", title: "One", url: "https://example.com/1", publishedAt: null },
    { topic: "AI", title: "Two", url: "https://example.com/2", publishedAt: "2026-08-01" },
  ];
  assert.equal(trendEvidenceFingerprint(first), trendEvidenceFingerprint([...first].reverse()));
});

test("prompt asks for synthesis instead of a topic or article dump", () => {
  const prompt = buildTrendRadarPrompt({
    candidates: [item("One", 9)],
    generatedAt: "2026-08-01T09:00:00.000Z",
    topics: ["AI agents", "legal technology"],
  });
  assert.match(prompt, /ONE concise Buzz briefing/);
  assert.match(prompt, /Return only one JSON object/);
  assert.match(prompt, /\"executive_snapshot\"/);
  assert.match(prompt, /1–3 developments/);
  assert.match(prompt, /1–2 Monitor entries/);
  assert.match(prompt, /Check this out for our workflow/);
  assert.match(prompt, /Ignore generic AI-agent/);
  assert.match(prompt, /official website or repository/);
  assert.match(prompt, /Never add a Sources section, per-topic sections, an article dump/);
  assert.match(prompt, /Omit a subscribed topic entirely/);
  assert.match(prompt, /why_it_matters under 500 characters/);
});

test("normalizeTrendDigest rejects short or oversized machine payloads", () => {
  assert.equal(normalizeTrendDigest("too short"), "");
  assert.equal(normalizeTrendDigest("x".repeat(300), 120), "");
});

test("buildTrendRadarWebhookPayload emits the exact bounded tech-radar-v1 shape", () => {
  const candidates = [item("Procurement rule", 9, "https://example.com/procurement")];
  const payload = buildTrendRadarWebhookPayload({
    rawDigest: JSON.stringify({
      title: "Trend Radar — 2026-08-09",
      executive_snapshot: ["Procurement evidence requirements are tightening for Indian enterprise buyers."],
      developments: [{
        headline: "Refresh bid evidence pack",
        why_it_matters: "Affects public-sector bid qualification; Pangolier should review the checklist this week; confidence: high.",
        source_url: "https://example.com/procurement",
      }],
      recommended_actions: ["Monitor: track the final notification; promote when an active tender adopts the new requirement."],
    }),
    reportId: "trend-radar-0123456789abcdef",
    publishedAt: "2026-08-09T10:31:03.450Z",
    candidates,
  });

  assert.deepEqual(Object.keys(payload).sort(), [
    "developments",
    "executive_snapshot",
    "published_at",
    "recommended_actions",
    "report_id",
    "title",
  ]);
  assert.equal(payload.developments[0].source_url, candidates[0].url);
  assert.equal(payload.report_id, "trend-radar-0123456789abcdef");
});

test("buildTrendRadarWebhookPayload clips over-long model prose at the bridge limits", () => {
  const longText = Array.from({ length: 90 }, (_, index) => `signal${index}`).join(" ");
  const payload = buildTrendRadarWebhookPayload({
    rawDigest: JSON.stringify({
      title: `Trend Radar — ${longText}`,
      executive_snapshot: [longText],
      developments: [{
        headline: longText,
        why_it_matters: longText,
        source_url: "https://example.com/supplied",
      }],
      recommended_actions: [`Monitor: ${longText}`],
    }),
    reportId: "trend-radar-0123456789abcdef",
    publishedAt: "2026-08-09T10:31:03.450Z",
    candidates: [item("Known", 9, "https://example.com/supplied")],
  });

  assert.ok(payload.title.length <= 160);
  assert.ok(payload.executive_snapshot[0].length <= 280);
  assert.ok(payload.developments[0].headline.length <= 180);
  assert.ok(payload.recommended_actions[0].length <= 280);
  const why = payload.developments[0].why_it_matters;
  assert.ok(why.length <= 500);
  assert.ok(why.endsWith("…"));
  // The clip lands on a word boundary of the original text.
  const kept = why.slice(0, -1);
  assert.ok(longText.startsWith(kept));
  assert.equal(longText[kept.length], " ");
});

test("buildTrendRadarWebhookPayload rejects sources that were not supplied as evidence", () => {
  assert.throws(
    () => buildTrendRadarWebhookPayload({
      rawDigest: JSON.stringify({
        title: "Trend Radar — 2026-08-09",
        executive_snapshot: ["One material change for Acme."],
        developments: [{
          headline: "Do something",
          why_it_matters: "A concrete owner and confidence statement.",
          source_url: "https://example.com/not-supplied",
        }],
        recommended_actions: ["Monitor: confirm the threshold."],
      }),
      reportId: "trend-radar-0123456789abcdef",
      publishedAt: "2026-08-09T10:31:03.450Z",
      candidates: [item("Known", 9, "https://example.com/supplied")],
    }),
    /supplied evidence URLs/,
  );
});

function actionDigest(overrides = {}) {
  return JSON.stringify({
    title: "Trend Radar — 2026-08-09",
    executive_snapshot: ["One material change for Acme."],
    developments: [{
      headline: "Review the procurement checklist",
      why_it_matters: "A concrete owner and confidence statement.",
      source_url: "https://example.com/supplied",
    }],
    recommended_actions: ["Monitor: confirm the threshold."],
    ...overrides,
  });
}

function buildActionPayload(rawDigest) {
  return buildTrendRadarWebhookPayload({
    rawDigest,
    reportId: "trend-radar-0123456789abcdef",
    publishedAt: "2026-08-09T10:31:03.450Z",
    candidates: [item("Known", 9, "https://example.com/supplied")],
  });
}

test("recommended_actions keeps the first two of four entries", () => {
  const payload = buildActionPayload(actionDigest({
    recommended_actions: [" Monitor: first. ", "Monitor: second.", "Monitor: third.", "Monitor: fourth."],
  }));
  assert.deepEqual(payload.recommended_actions, ["Monitor: first.", "Monitor: second."]);
});

test("recommended_actions skips an empty first entry in an over-long list", () => {
  const payload = buildActionPayload(actionDigest({
    recommended_actions: ["", " Monitor: first. ", "Monitor: second."],
  }));
  assert.deepEqual(payload.recommended_actions, ["Monitor: first.", "Monitor: second."]);
});

test("recommended_actions ignores non-strings and clips usable entries", () => {
  const payload = buildActionPayload(actionDigest({
    recommended_actions: [null, 42, {}, "  ", ` Monitor: ${"signal ".repeat(60)}`, "Monitor: second."],
  }));
  assert.equal(payload.recommended_actions.length, 2);
  assert.ok(payload.recommended_actions[0].length <= 280);
  assert.ok(payload.recommended_actions[0].endsWith("…"));
  assert.equal(payload.recommended_actions[1], "Monitor: second.");
});

test("recommended_actions reports empty, missing, non-array, and unusable values with a retryable code", () => {
  for (const recommended_actions of [[], undefined, null, "Monitor: not an array.", [null, 42, "  "]]) {
    assert.throws(
      () => buildActionPayload(actionDigest({ recommended_actions })),
      { code: "TREND_RADAR_ACTIONS_EMPTY" },
    );
  }
});

test("generateTrendRadarReport returns a valid first response without retrying", async () => {
  const prompts = [];
  const result = await generateTrendRadarReport({
    callModel: async (prompt) => {
      prompts.push(prompt);
      return actionDigest();
    },
    prompt: "Original prompt",
    buildPayload: buildActionPayload,
  });
  assert.equal(result.attempts, 1);
  assert.deepEqual(prompts, ["Original prompt"]);
  assert.deepEqual(result.report, buildActionPayload(actionDigest()));
});

test("generateTrendRadarReport retries empty actions once with a correction paragraph", async () => {
  const prompts = [];
  const logs = [];
  const built = [];
  const responses = [actionDigest({ recommended_actions: [] }), actionDigest()];
  const result = await generateTrendRadarReport({
    callModel: async (prompt) => {
      prompts.push(prompt);
      return responses[prompts.length - 1];
    },
    prompt: "Original prompt",
    buildPayload: (raw) => {
      built.push(raw);
      return buildActionPayload(raw);
    },
    log: (message) => logs.push(message),
  });
  assert.equal(result.attempts, 2);
  assert.deepEqual(result.report, buildActionPayload(responses[1]));
  assert.deepEqual(built, responses);
  assert.deepEqual(prompts, [
    "Original prompt",
    "Original prompt\n\nYour previous response had no usable recommended_actions. Return the same JSON object with recommended_actions containing 1-2 Monitor entries.",
  ]);
  assert.equal(logs.length, 1);
});

test("generateTrendRadarReport does not retry unsupported fields", async () => {
  let calls = 0;
  const logs = [];
  await assert.rejects(generateTrendRadarReport({
    callModel: async () => {
      calls += 1;
      return actionDigest({ unsupported: true });
    },
    prompt: "Original prompt",
    buildPayload: buildActionPayload,
    log: (message) => logs.push(message),
  }), /unsupported fields/);
  assert.equal(calls, 1);
  assert.equal(logs.length, 0);
});

test("generateTrendRadarReport throws when the regenerated actions are still empty", async () => {
  let calls = 0;
  await assert.rejects(generateTrendRadarReport({
    callModel: async () => {
      calls += 1;
      return actionDigest({ recommended_actions: [] });
    },
    prompt: "Original prompt",
    buildPayload: buildActionPayload,
  }), { code: "TREND_RADAR_ACTIONS_EMPTY" });
  assert.equal(calls, 2);
});
