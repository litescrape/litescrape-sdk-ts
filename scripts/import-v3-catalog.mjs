import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import * as prettier from "prettier";

// Regenerates everything that follows the API's OpenAPI contract
// (https://api.litescrape.com/api/openapi.json, or a saved copy of it):
//   tests/fixtures/contract.json  the contract trimmed to what the SDK checks, one endpoint per line
//   src/generated.ts              a request class for every live endpoint models.ts does not define itself
//   README.md                     the endpoint table and count
// models.ts keeps the classes with cross-field rules written by hand. tests/contract.test.mjs fails when
// one of those no longer accepts what the contract does, naming the parameter to edit.

const at = (path) => new URL(`../${path}`, import.meta.url);
const read = (path) => readFileSync(at(path), "utf8");

// Slugs and names that do not follow from the route.
const SLUGS = {
  "/api/google/maps/popular-times": "google_maps_live_foot_traffic",
  "/api/google/maps/photo-meta": "google_maps_photo",
};
const BRANDS = { 1688: "Alibaba1688", arxiv: "Arxiv", ebay: "Ebay", eprice: "Eprice" };
// Routes sent differently from the rule in readContract.
const METHODS = {
  // Boolean options are only read from a JSON body.
  "/api/aliexpress/product": "POST",
  // Arrays are also read as JSON text in the query string.
  "/api/realtor/search": "GET",
  "/api/zillow/search": "GET",
};
// Nested objects of generated endpoints and the schema in validation.ts for each.
const OBJECTS = { Message: "chatMessage" };
const TYPES = ["string", "integer", "number", "boolean", "array"];
const BOUNDS = [
  "minimum",
  "maximum",
  "exclusiveMinimum",
  "exclusiveMaximum",
  "minLength",
  "maxLength",
  "minItems",
  "maxItems",
];

const fail = (message) => {
  throw new Error(message);
};

/**
 * A parameter's types, choices, and bounds. Nested objects keep only their name. Patterns are left out:
 * the API normalizes case, whitespace, and links before it matches them, and widens them over time, so
 * checking them here would reject requests the API accepts.
 */
function trim(schema) {
  if (schema.$ref) return { object: schema.$ref.split("_").at(-1) };
  if (schema.anyOf) {
    const options = schema.anyOf.filter((option) => option.type !== "null").map(trim);
    return options.length === 1 ? options[0] : { anyOf: options };
  }
  if ("const" in schema || schema.enum) return { enum: schema.enum ?? [schema.const] };
  if (!TYPES.includes(schema.type))
    fail(`Unsupported parameter schema: ${JSON.stringify(schema).slice(0, 300)}`);
  const result = Object.fromEntries(
    ["type", ...BOUNDS].filter((k) => k in schema).map((k) => [k, schema[k]]),
  );
  if (schema.prefixItems) result.prefixItems = schema.prefixItems.map(trim);
  else if (schema.items) result.items = trim(schema.items);
  return result;
}

const capitalize = (word) => word.slice(0, 1).toUpperCase() + word.slice(1);

/** tiktok_shop_product from "TikTok Shop" is TikTokShopProduct. */
function className(path, slug, provider) {
  const brand = path.split("/")[2];
  const words = provider
    .normalize("NFKD")
    .replace(/[^\x00-\x7f]/g, "")
    .replace(/\.com$/, "")
    .match(/[A-Za-z0-9]+/g);
  let name = words.map((w) => capitalize(/^[A-Z0-9]+$/.test(w) ? w.toLowerCase() : w)).join("");
  if (name.toLowerCase() !== brand.replaceAll("-", "")) name = brand.split("-").map(capitalize).join("");
  return (
    (BRANDS[brand] ?? name) +
    slug
      .slice(brand.length + 1)
      .split("_")
      .map(capitalize)
      .join("")
  );
}

function readContract(spec) {
  const contract = {};
  for (const [path, operations] of Object.entries(spec.paths)) {
    const about = operations.post?.["x-litescrape"];
    if (!about || !path.startsWith("/api/") || path.endsWith("/async")) continue;
    let schema = operations.post.requestBody.content["application/json"].schema;
    if (schema.$ref) schema = spec.components.schemas[schema.$ref.split("/").at(-1)];
    const query = new Set(operations.get?.parameters?.map((parameter) => parameter.name));
    const slug = SLUGS[path] ?? path.slice("/api/".length).replace(/[/-]/g, "_");
    if (contract[slug]) fail(`Two routes share the slug ${slug}`);
    // Nested objects and lists need a JSON body; everything else fits a query string.
    const bodyOnly = about.postOnly || Object.keys(schema.properties).some((name) => !query.has(name));
    contract[slug] = {
      path,
      class: className(path, slug, about.provider),
      description: about.description.split("\n")[0],
      method: METHODS[path] ?? (bodyOnly ? "POST" : "GET"),
      retired: Boolean(operations.post.deprecated),
      required: schema.required ?? [],
      parameters: Object.fromEntries(
        Object.entries(schema.properties).map(([name, value]) => [name, trim(value)]),
      ),
      example: schema.examples[0],
    };
  }
  return Object.fromEntries(Object.entries(contract).sort(([a], [b]) => (a < b ? -1 : 1)));
}

const call = (name, ...bounds) => {
  while (bounds.length && bounds.at(-1) === undefined) bounds.pop();
  return `${name}(${bounds.map(String).join(", ")})`;
};

/** A zod expression built from the helpers in validation.ts. */
function expression(schema) {
  if (schema.anyOf) return `z.union([${schema.anyOf.map(exact).join(", ")}])`;
  if (schema.object) return OBJECTS[schema.object] ?? fail(`No schema for nested object ${schema.object}`);
  if (schema.enum) {
    const values = schema.enum.map((value) => JSON.stringify(value)).join(", ");
    if (schema.enum.every(Number.isInteger)) return `choice(${values})`;
    if (schema.enum.some((value) => typeof value !== "string")) return `z.literal([${values}])`;
    const names = `z.enum([${values}])`;
    return schema.enum.every((value) => /^\d+$/.test(value)) ? `text.pipe(${names})` : names;
  }
  if (schema.type === "string")
    return schema.minLength === undefined && schema.maxLength === undefined
      ? "text"
      : call("string", schema.minLength, schema.maxLength);
  if (schema.type === "integer") {
    // Whole numbers above 0 are the ones from 1.
    const { exclusiveMinimum: above, exclusiveMaximum: below } = schema;
    return call(
      "int",
      above === undefined ? schema.minimum : above + 1,
      below === undefined ? schema.maximum : below - 1,
    );
  }
  if ("exclusiveMinimum" in schema || "exclusiveMaximum" in schema)
    fail(`Unsupported bound: ${JSON.stringify(schema)}`);
  if (schema.type === "number") return call("decimal", schema.minimum, schema.maximum);
  if (schema.type === "boolean") return "boolean";
  return `list(${expression(schema.items)}, ${schema.minItems ?? 0}, ${schema.maxItems ?? "Infinity"})`;
}

/** Alternatives keep the caller's own type: a count of 2 must not become the text "2". */
function exact(schema) {
  if (schema.type === "array") return `z.array(${exact(schema.items)}).max(${schema.maxItems ?? "Infinity"})`;
  const [min, max] =
    schema.type === "string" ? [schema.minLength, schema.maxLength] : [schema.minimum, schema.maximum];
  const type = { string: "z.string()", integer: "z.number().int()", number: "z.number()" }[schema.type];
  if (!type) return expression(schema);
  return type + (min === undefined ? "" : `.min(${min})`) + (max === undefined ? "" : `.max(${max})`);
}

export function generate(contract) {
  const written = new Set(
    [...read("src/models.ts").matchAll(/defineRequest\(\s*"(\w+)"/g)].map((match) => match[1]),
  );
  const entries = Object.entries(contract).filter(([slug, entry]) => !written.has(slug) && !entry.retired);
  const names = entries.map(([, entry]) => entry.class);
  if (new Set(names).size !== names.length) fail("Two generated classes share a name; add one to BRANDS");
  const body = entries.map(([slug, entry]) => {
    const fields = Object.entries(entry.parameters).map(([name, schema]) => {
      const value = expression(schema);
      return `${name}: ${entry.required.includes(name) ? value : `opt(${value})`}`;
    });
    const options = entry.method === "POST" ? ', [], "POST"' : "";
    return `/** ${entry.method} ${entry.path}: ${entry.description} */
export const ${entry.class} = defineRequest("${slug}", "${entry.path}", { ...base, ${fields.join(", ")} }${options});
export type ${entry.class} = InstanceType<typeof ${entry.class}>;`;
  });
  const helpers = [
    "base",
    "optional as opt",
    "text",
    "boolean",
    "string",
    "int",
    "decimal",
    "choice",
    "list",
    "chatMessage",
    "defineRequest",
  ];
  const source = body.join("\n");
  const used = helpers.filter((name) => new RegExp(`\\b${name.split(" ").at(-1)}\\b`).test(source));
  return `// Generated by scripts/import-v3-catalog.mjs from the API contract. Do not edit.
import { z } from "zod";
import { ${used.join(", ")} } from "./validation.js";

${source}
`;
}

export function readme(text, contract) {
  const live = Object.entries(contract).filter(([, entry]) => !entry.retired);
  const rows = live.map(
    ([slug, entry]) => `| \`${entry.class}\` | \`${slug}\` | \`${entry.method} ${entry.path}\` |`,
  );
  const table = ["| Request class | Endpoint slug | Route |", "| --- | --- | --- |", ...rows].join("\n");
  return text
    .replace(/(<!-- endpoints -->\n)[^]*?(\n<!-- \/endpoints -->)/, (_, a, b) => `${a}\n${table}\n${b}`)
    .replace(/\b\d+ endpoints\b/g, `${live.length} endpoints`);
}

export async function format(text, path) {
  const filepath = fileURLToPath(at(path));
  return prettier.format(text, { ...(await prettier.resolveConfig(filepath)), filepath });
}

async function main(source) {
  if (!source) fail("Usage: node scripts/import-v3-catalog.mjs <openapi.json path or URL>");
  const spec = /^https?:\/\//.test(source)
    ? await (await fetch(source)).json()
    : JSON.parse(readFileSync(source, "utf8"));
  const contract = readContract(spec);
  const lines = Object.entries(contract).map(
    ([slug, entry]) => `${JSON.stringify(slug)}: ${JSON.stringify(entry)}`,
  );
  writeFileSync(at("tests/fixtures/contract.json"), `{\n${lines.join(",\n")}\n}\n`);
  writeFileSync(at("src/generated.ts"), await format(generate(contract), "src/generated.ts"));
  writeFileSync(at("README.md"), await format(readme(read("README.md"), contract), "README.md"));
  const retired = Object.keys(contract).filter((slug) => contract[slug].retired);
  console.log(`${lines.length - retired.length} live endpoints; retired: ${retired.join(", ") || "none"}`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  await main(process.argv[2]);
