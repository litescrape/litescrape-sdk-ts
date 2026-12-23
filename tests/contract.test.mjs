import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import * as sdk from "../dist/esm/index.js";
import { format, generate, readme } from "../scripts/import-v3-catalog.mjs";

const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");
// The published contract trimmed by scripts/import-v3-catalog.mjs, keyed by endpoint slug.
const contract = JSON.parse(read("fixtures/contract.json"));
// Values the API reads as "not set".
const notSet = new Set(["google_shopping.sort_by="]);
// The contract lists q as optional, but the API rejects a product lookup without it.
const stricter = { google_shopping_product: ["q"] };

test("registry matches the contract", () => {
  assert.deepEqual(Object.keys(sdk.REQUEST_TYPES).sort(), Object.keys(contract));
  for (const [slug, entry] of Object.entries(contract)) {
    const Constructor = sdk.REQUEST_TYPES[slug];
    assert.equal(sdk[entry.class], Constructor, slug);
    assert.deepEqual(
      [Constructor.endpoint, Constructor.path, Constructor.method],
      [slug, entry.path, entry.method],
    );
    assert.deepEqual(
      [...Constructor.parameters].sort(),
      [...new Set([...Object.keys(entry.parameters), "timeout"])].sort(),
      slug,
    );
  }
});

test("generated files are current", async () => {
  assert.equal(read("../src/generated.ts"), await format(generate(contract), "src/generated.ts"));
  assert.equal(read("../README.md"), await format(readme(read("../README.md"), contract), "README.md"));
});

test("every documented example validates and serializes to what the API expects", () => {
  for (const [slug, { example }] of Object.entries(contract)) {
    const request = sdk.parseRequest({ endpoint: slug, ...example });
    assert.ok(request instanceof sdk.ScrapeRequest);
    assert.deepEqual(new sdk.REQUEST_TYPES[slug](example).body(), request.body());
    if (request.method === "POST") {
      assert.deepEqual(request.body(), example, slug);
      continue;
    }
    const query = request.queryParams();
    for (const [name, value] of Object.entries(example))
      assert.deepEqual(typeof value === "string" ? query[name] : JSON.parse(query[name]), value, slug);
    // Query strings validate to the same request, so objects built from URLs work too.
    if (!Object.values(example).some(Array.isArray))
      assert.deepEqual(sdk.parseRequest({ endpoint: slug, ...query }).queryParams(), query, slug);
  }
});

test("required parameters are the contract's", () => {
  for (const [slug, { example, required }] of Object.entries(contract))
    for (const name of [...required, ...(stricter[slug] ?? [])]) {
      const { [name]: _, ...rest } = example;
      assert.throws(() => sdk.parseRequest({ endpoint: slug, ...rest }), sdk.ValidationError, slug);
    }
});

/** Values at the edge of what the contract accepts. */
function samples(schema) {
  if (schema.anyOf) return schema.anyOf.flatMap(samples);
  if (schema.enum) return schema.enum;
  if (schema.type === "boolean") return [true, false];
  if (schema.type === "integer" || schema.type === "number") {
    const edges = [schema.minimum, schema.maximum].filter((edge) => edge !== undefined);
    return edges.length ? edges : [1];
  }
  if (schema.type === "array" && schema.items?.enum) return schema.items.enum.map((value) => [value]);
  return [];
}

test("choices and bounds are no narrower than the contract", () => {
  const rejected = [];
  for (const [slug, { method, parameters }] of Object.entries(contract))
    for (const [name, schema] of Object.entries(parameters))
      for (const value of samples(schema)) {
        const forms = [value];
        if (method === "GET" && ["number", "boolean"].includes(typeof value)) forms.push(String(value));
        for (const form of forms)
          try {
            sdk.parseRequest({ endpoint: slug, [name]: form });
          } catch (error) {
            // Only complaints about the value itself count, not the parameters it was sent without.
            const about = error.problems.some(([, message]) =>
              new RegExp(`(?:^|\\W)${name}(?:\\.\\d+)*: `).test(message),
            );
            if (about && !notSet.has(`${slug}.${name}=${value}`))
              rejected.push(`${slug}.${name}=${JSON.stringify(form)}`);
          }
      }
  assert.deepEqual(rejected, []);
});

test("a parameter named path is sent without hiding the route", () => {
  const request = new sdk.HuggingFaceFiles({ repo_id: "openai/gpt-oss-20b", path: "metal" });
  assert.equal(request.path, "/api/huggingface/files");
  assert.equal(request.queryParams().path, "metal");
  assert.deepEqual(request.withTimeout(5).queryParams(), {
    path: "metal",
    repo_id: "openai/gpt-oss-20b",
    timeout: "5",
  });
});
