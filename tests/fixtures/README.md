`contract.json` is the Litescrape v3 API's OpenAPI contract (`/api/openapi.json`) trimmed to each
endpoint's route, method, parameters, and documented example. Refresh it, the generated request classes,
and the README's endpoint table with `node scripts/import-v3-catalog.mjs <openapi.json path or URL>`.

`stores.json` is imported from the MIT-licensed Python SDK at
https://github.com/litescrape/litescrape-sdk (version 0.8.0). The package LICENSE retains the same Litescrape copyright notice. It preserves
all 547 Store contract cases. Long boundary strings use `$repeat` or base64-encoded `$gzip`
representations, expanded losslessly by the tests. Refresh with
`node scripts/import-python-fixtures.mjs <python-sdk-checkout>` and update the source version here.
