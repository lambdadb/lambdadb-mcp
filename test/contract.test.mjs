import assert from "node:assert/strict";
import { createServer as createHttpServer } from "node:http";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/ajv";
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { queryCollectionRequestBodyToJSON } from "@functional-systems/lambdadb/models/operations";
const root = process.env.MCP_TEST_ROOT ? pathToFileURL(`${process.env.MCP_TEST_ROOT}/`) : new URL("../", import.meta.url);
const { getEnvConfig } = await import(new URL("dist/config/env.js", root));
const { createServer } = await import(new URL("dist/server/createServer.js", root));

// LambdaDB develop d1a76659884a9ed09283a0b2e2989897dc799247:
// CollectionResponse has no collectionStatus; dataUpdatedAt is absent before a commit.
const timestamp = 1789600000123;
const collection = {
  projectName: "test", collectionName: "items",
  indexConfigs: { title: { type: "text" }, category: { type: "keyword" }, metadata: { type: "object", objectIndexConfigs: { category: { type: "keyword" } } } },
  description: "Contract fixture", tags: { env: "test" },
  numPartitions: 1, numDocs: 0, defaultBranchName: "main",
  snapshotRetentionInDays: 30, createdAt: timestamp, updatedAt: timestamp
};
// Public contract 1.3.0: createCollection returns the full collection shape.
const created = collection;
const docs = [{ collection: "items", doc: { id: "one", title: "Test" }, score: 1 }];
const query = { query: { queryString: { query: "*:*" } } };
const lexical = { queryString: { query: "title:restore" } };
const vector = { knn: { field: "embedding", queryVector: [1, 0], k: 30 } };
const bayesian = { bayesian: [lexical, vector] };

async function harness(t, { write = false, respond } = {}) {
  const requests = [];
  const api = createHttpServer(async (req, res) => {
    try {
      let raw = "";
      for await (const chunk of req) raw += chunk;
      const request = { method: req.method, url: new URL(req.url, baseUrl), headers: req.headers, body: raw ? JSON.parse(raw) : undefined };
      requests.push(request);
      const reply = await respond?.(request) ?? { body: { message: "Success" } };
      res.writeHead(reply.status ?? 200, { "content-type": "application/json" });
      res.end(reply.raw ?? JSON.stringify(reply.body));
    } catch (error) {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ message: String(error) }));
    }
  });
  await new Promise((resolve) => api.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${api.address().port}`;
  const config = getEnvConfig({
    LAMBDADB_BASE_URL: baseUrl, LAMBDADB_PROJECT_NAME: "test",
    LAMBDADB_PROJECT_API_KEY: "test-secret", ...(write ? { LAMBDADB_MCP_ENABLE_WRITE_TOOLS: "true" } : {})
  });
  const server = createServer(config);
  const client = new Client({ name: "contract-test", version: "1.0.0" });
  const protocolErrors = [];
  client.onerror = error => protocolErrors.push(error);
  const [inMemoryClient, serverTransport] = InMemoryTransport.createLinkedPair();
  const clientTransport = process.env.MCP_TEST_BIN ? new StdioClientTransport({
    command: process.platform === "win32" ? process.execPath : process.env.MCP_TEST_BIN,
    args: process.platform === "win32" ? [process.env.MCP_TEST_BIN] : [],
    cwd: process.env.MCP_TEST_CWD,
    stderr: "pipe",
    env: {
      PATH: process.env.PATH,
      LAMBDADB_BASE_URL: baseUrl, LAMBDADB_PROJECT_NAME: "test",
      LAMBDADB_PROJECT_API_KEY: "test-secret",
      ...(write ? { LAMBDADB_MCP_ENABLE_WRITE_TOOLS: "true" } : {})
    }
  }) : inMemoryClient;
  let stderr = "";
  if (process.env.MCP_TEST_BIN) clientTransport.stderr.on("data", chunk => { stderr += chunk; });
  t.after(async () => {
    await client.close();
    await server.close();
    assert.deepEqual(protocolErrors, [], "stdout must contain only valid MCP messages");
    assert.equal(stderr, "", "Successful tool calls must not leak diagnostics or credentials");
    await new Promise((resolve, reject) => api.close((error) => error ? reject(error) : resolve()));
  });
  if (!process.env.MCP_TEST_BIN) await server.connect(serverTransport);
  await client.connect(clientTransport);
  if (process.env.MCP_TEST_VERSION) assert.equal(client.getServerVersion().version, process.env.MCP_TEST_VERSION);
  return {
    client, requests, baseUrl,
    call: (name, args = {}) => client.callTool({ name: `lambdadb_${name}`, arguments: args })
  };
}

function data(result) {
  assert.notEqual(result.isError, true, JSON.stringify(result));
  return JSON.parse(result.content[0].text.split("\n\n").slice(1).join("\n\n"));
}

test("read-only is the default; write tools require explicit opt-in", async (t) => {
  const read = await harness(t);
  assert.match(read.client.getInstructions(), /Only read tools are enabled/);
  assert.ok(!read.client.getInstructions().includes("test-secret"));
  const tools = (await read.client.listTools()).tools;
  assert.equal(tools.length, 11);
  assert.ok(tools.every((tool) => tool.annotations.readOnlyHint === true));
  assert.equal((await read.call("create_collection", { collectionName: "items", indexConfigs: collection.indexConfigs })).isError, true);
  assert.equal(read.requests.length, 0);
  const write = await harness(t, { write: true });
  assert.match(write.client.getInstructions(), /Write tools are enabled/);
  assert.match(write.client.getInstructions(), /alias retarget or branch rollback/);
  assert.ok(!write.client.getInstructions().includes("test-secret"));
  const enabled = (await write.client.listTools()).tools;
  assert.equal(enabled.length, 27);
  const create = enabled.find((tool) => tool.name === "lambdadb_create_collection");
  assert.ok(create.inputSchema.required.includes("indexConfigs"));
  const list = enabled.find((tool) => tool.name === "lambdadb_list_docs");
  assert.ok(list.inputSchema.properties.ref);
  assert.equal(list.inputSchema.properties.consistentRead.type, "boolean");
});

test("tool input schemas use object roots without Bedrock-rejected composition", async (t) => {
  const h = await harness(t, { write: true });
  const tools = (await h.client.listTools()).tools;
  assert.equal(tools.length, 27);
  for (const tool of tools) {
    assert.equal(tool.inputSchema.type, "object", tool.name);
    for (const keyword of ["allOf", "anyOf", "oneOf"]) {
      assert.equal(Object.hasOwn(tool.inputSchema, keyword), false, `${tool.name}: ${keyword}`);
    }
  }
  assert.equal(h.requests.length, 0);
});

test("list/get accept current metadata and preserve millisecond timestamps", async (t) => {
  for (const extra of [{}, { dataUpdatedAt: timestamp + 1, partitionConfig: null }]) {
    const wire = { ...collection, ...extra };
    const h = await harness(t, { respond: (req) => ({ body: req.url.pathname.endsWith("/items")
      ? { collection: wire } : { collections: [wire], nextPageToken: "next" } }) });
    const listing = await h.call("list_collections", { size: 2, pageToken: "previous" });
    assert.ok(listing.content[0].text.startsWith("Collections in project test.\n\n"), listing.content[0].text);
    const listed = data(listing);
    const fetched = data(await h.call("get_collection", { collectionName: "items" }));
    assert.deepEqual(listed.collections[0], fetched.collection);
    assert.equal(listed.nextPageToken, "next");
    assert.equal(fetched.collection.createdAt, new Date(timestamp).toISOString());
    assert.equal(fetched.collection.dataUpdatedAt, extra.dataUpdatedAt ? new Date(extra.dataUpdatedAt).toISOString() : undefined);
    assert.deepEqual(fetched.collection.indexConfigs, collection.indexConfigs);
    assert.deepEqual(fetched.collection.tags, collection.tags);
    assert.equal(fetched.collection.defaultBranchName, "main");
    assert.equal(fetched.collection.snapshotRetentionInDays, 30);
    assert.equal(h.requests[0].url.searchParams.get("pageToken"), "previous");
  }
});

test("omitted tool arguments permit optional inputs and still reject required inputs", async (t) => {
  const h = await harness(t, { respond: () => ({ body: { collections: [] } }) });
  const listed = await h.client.request({
    method: "tools/call", params: { name: "lambdadb_list_collections" }
  }, CallToolResultSchema);
  assert.deepEqual(data(listed), { collections: [] });
  assert.equal(h.requests.length, 1);
  assert.equal(h.requests[0].method, "GET");
  assert.equal(h.requests[0].url.pathname, "/projects/test/collections");
  const rejected = await h.client.request({
    method: "tools/call", params: { name: "lambdadb_get_collection" }
  }, CallToolResultSchema);
  assert.equal(rejected.isError, true);
  assert.match(rejected.content[0].text, /Invalid arguments.*collectionName/s);
  assert.equal(h.requests.length, 1, "Missing required inputs must not reach HTTP");
});

test("create accepts HTTP 201 and sends metadata and retention", async (t) => {
  const h = await harness(t, { write: true, respond: () => ({ status: 201, body: { collection: created } }) });
  const input = { collectionName: "items", indexConfigs: collection.indexConfigs,
    description: "Contract fixture", tags: { env: "test" }, snapshotRetentionInDays: 30,
    partitionConfig: { fieldName: "tenant", dataType: "keyword", numPartitions: 2 } };
  const result = data(await h.call("create_collection", input));
  const iso = new Date(timestamp).toISOString();
  assert.deepEqual(result.collection, { ...collection, createdAt: iso, updatedAt: iso });
  assert.equal(h.requests[0].method, "POST");
  assert.deepEqual(h.requests[0].body, input);
});

test("all 49 analyzers reach collection creation without altering analyzer lists", async (t) => {
  const h = await harness(t, { write: true, respond: () => ({ status: 201, body: { collection: created } }) });
  const analyzers = ["standard", "english", "korean", "japanese", "chinese", "cjk", "arabic", "french",
    "german", "hindi", "indonesian", "italian", "portuguese", "russian", "spanish", "turkish",
    "armenian", "basque", "bengali", "brazilian", "bulgarian", "catalan", "czech", "danish", "dutch",
    "estonian", "finnish", "galician", "greek", "hungarian", "irish", "latvian", "lithuanian", "norwegian",
    "persian", "romanian", "serbian", "sorani", "swedish", "thai", "simple", "whitespace", "stop", "keyword",
    "pattern", "fingerprint", "nepali", "tamil", "telugu"];
  const schema = (await h.client.listTools()).tools.find(tool => tool.name === "lambdadb_create_collection").inputSchema;
  const validate = new AjvJsonSchemaValidator().getValidator(schema);
  assert.equal(analyzers.length, 49);
  const createTool = (await h.client.listTools()).tools.find(tool => tool.name === "lambdadb_create_collection");
  for (const name of analyzers) assert.ok(createTool.inputSchema.properties.indexConfigs.description.includes(name));
  for (const names of [undefined, ...analyzers.map(name => [name]), analyzers, [], ["chinese", "chinese"]]) {
    const input = { collectionName: "items", indexConfigs: { title: { type: "text", ...(names === undefined ? {} : { analyzers: names }) } } };
    assert.equal(validate(input).valid, true);
    data(await h.call("create_collection", input));
    assert.deepEqual(h.requests.at(-1).body, input);
  }
  const accepted = h.requests.length;
  assert.equal((await h.call("create_collection", {
    collectionName: "items", indexConfigs: { title: { type: "text", analyzers: ["unknown"] } }
  })).isError, true);
  for (const analyzers of [["English"], ["KEYWORD"]]) {
    assert.equal((await h.call("create_collection", { collectionName: "items", indexConfigs: { title: { type: "text", analyzers } } })).isError, true);
  }
  assert.equal(h.requests.length, accepted);
});

test("facet JSON Schema, tool validation and SDK requests agree on optional/null sizes and limits", async (t) => {
  const h = await harness(t, { respond: () => ({ body: { docs: [], total: 0, took: 1, isDocsInline: true, facets: {} } }) });
  const schema = (await h.client.listTools()).tools.find(tool => tool.name === "lambdadb_query_collection").inputSchema;
  const validate = new AjvJsonSchemaValidator().getValidator(schema);
  assert.deepEqual(schema.required, ["collectionName"]);
  assert.equal(schema.properties.facets.maxProperties, 5);
  assert.equal(schema.properties.facets.additionalProperties.additionalProperties, false);
  const valid = [
    {}, { size: 1 }, { size: 100 }, { facets: {} },
    { size: 0, facets: { category: {} } },
    { size: 0, facets: { category: {} }, rerank: null },
    { size: 0, facets: { category: { size: null } } },
    { facets: { category: { size: 1 } } }, { facets: { category: { size: 100 } } },
    { ...query, size: 2, facets: { category: { size: 10 }, "metadata.category": {} } },
    { facets: Object.fromEntries(["a", "b", "c", "d", "e"].map(key => [key, {}])) },
    // The SDK leaves field-name semantics to the service; do not invent a nonempty-name constraint.
    { facets: { "": {} } }
  ];
  for (const input of valid) {
    assert.equal(validate({ collectionName: "items", ...input }).valid, true, JSON.stringify(input));
    data(await h.call("query_collection", { collectionName: "items", ...input }));
    const body = h.requests.at(-1).body;
    assert.deepEqual(body, JSON.parse(queryCollectionRequestBodyToJSON(input)));
    assert.deepEqual(body.facets, input.facets, "Do not inject bucket defaults or drop null");
    assert.equal(Object.hasOwn(body, "query"), Object.hasOwn(input, "query"));
    assert.equal(Object.hasOwn(body, "size"), Object.hasOwn(input, "size"));
    assert.equal(h.requests.at(-1).method, "POST");
    assert.ok(h.requests.at(-1).url.pathname.endsWith("/query"));
  }
  const invalidFacets = [
    { size: 0 }, { size: 0, facets: {} }, { facets: null }, { facets: [] },
    { facets: { category: null } }, { facets: { category: [] } },
    { facets: { category: { size: 0 } } }, { facets: { category: { size: 101 } } },
    { facets: { category: { size: -1 } } }, { facets: { category: { size: 1.5 } } },
    { facets: { category: { size: "10" } } }, { facets: { category: { size: true } } },
    { facets: { category: { unknown: true } } },
    { facets: Object.fromEntries(["a", "b", "c", "d", "e", "f"].map(key => [key, {}])) }
  ];
  for (const input of invalidFacets) assert.throws(() => queryCollectionRequestBodyToJSON(input));
  const accepted = h.requests.length;
  for (const input of [...invalidFacets, { query: null }, { size: -1 }, { size: 1001 }, { size: null }, { size: 1.5 }]) {
    assert.equal(validate({ collectionName: "items", ...input }).valid, false, JSON.stringify(input));
    assert.equal((await h.call("query_collection", { collectionName: "items", ...input })).isError, true, JSON.stringify(input));
  }
  assert.equal(h.requests.length, accepted, "Invalid requests must not reach HTTP");
});

test("facet-only and document+facet results preserve counts and all search options", async (t) => {
  const facets = { category: { buckets: [{ value: "한국어", count: 12 }] }, "metadata.category": { buckets: [] } };
  for (const size of [0, 2]) {
    const response = { docs: size === 0 ? [] : docs, total: size === 0 ? 0 : docs.length, took: 7, isDocsInline: true, facets };
    const h = await harness(t, { respond: () => ({ body: response }) });
    for (const ref of [undefined, { kind: "branch", name: "dev" }, { kind: "tag", name: "release" }, { kind: "alias", name: "current" }]) {
      const input = { size, ...(size ? query : {}), facets: { category: { size: null }, "metadata.category": {} },
        ...(ref ? { ref } : {}), consistentRead: ref?.kind !== "tag", includeVectors: true,
        sort: [{ category: "ASC" }], fields: { include: ["title"], exclude: ["hidden"] },
        partitionFilter: { field: "tenant", in: ["test"] } };
      assert.deepEqual(data(await h.call("query_collection", { collectionName: "items", ...input })), response);
      assert.deepEqual(h.requests.at(-1).body, input);
    }
    assert.equal(h.requests.length, 4);
  }
});

test("document+facet metadata survives docsUrl hydration without download credentials", async (t) => {
  const facets = { category: { buckets: [{ value: "test", count: 20 }] } };
  for (const payload of [docs, [], { docs }]) {
    const h = await harness(t, { respond: req => req.url.pathname === "/download"
      ? { body: payload }
      : { body: { docs: [], total: 20, took: 7, isDocsInline: false, facets, docsUrl: `${req.url.origin}/download` } } });
    const result = data(await h.call("query_collection", { collectionName: "items", facets: { category: {} } }));
    assert.deepEqual(result.facets, facets);
    assert.deepEqual(result.docs, Array.isArray(payload) ? payload : docs);
    assert.equal(result.total, 20);
    assert.equal(result.took, 7);
    assert.equal(result.isDocsInline, true);
    assert.equal(h.requests.length, 2);
    assert.equal(h.requests[1].headers["x-api-key"], undefined);
    assert.equal(h.requests[1].headers.authorization, undefined);
  }
});

for (const [name, args] of [
  ["query_collection", { ...query, sort: [{ category: "ASC" }] }], ["fetch_docs", { ids: ["one"] }],
  ["list_docs", { sort: [{ category: "desc" }] }]
]) {
  test(`${name} forwards refs and consistentRead; only tag refs reject consistent reads locally`, async (t) => {
    const h = await harness(t, { respond: () => ({ body: { docs, total: 1, took: 1, isDocsInline: true } }) });
    for (const ref of [undefined, { kind: "branch", name: "dev" }, { kind: "tag", name: "release" }, { kind: "alias", name: "current" }]) {
      // The server resolves an alias; an alias that targets a tag fails there with HTTP 400.
      const consistentRead = ref?.kind !== "tag";
      data(await h.call(name, { collectionName: "items", ...args, ...(ref ? { ref } : {}), consistentRead }));
      assert.deepEqual(h.requests.at(-1).body.ref, ref);
      // List leaves false off the wire (see the list consistentRead false test).
      assert.equal(h.requests.at(-1).body.consistentRead, name === "list_docs" && !consistentRead ? undefined : consistentRead);
      if (args.sort) assert.deepEqual(h.requests.at(-1).body.sort, args.sort);
    }
    assert.equal(h.requests.length, 4);
    const tag = await h.call(name, { collectionName: "items", ...args, ref: { kind: "tag", name: "release" }, consistentRead: true });
    assert.equal(tag.isError, true);
    assert.match(tag.content[0].text, /consistentRead is supported only for Branch reads or an Alias that targets a Branch/);
    assert.equal(h.requests.length, 4);
  });
}

test("published sort schema and tool calls agree on case-insensitive directions", async (t) => {
  const h = await harness(t, { respond: () => ({ body: { docs, total: 1, took: 1, isDocsInline: true } }) });
  const tools = (await h.client.listTools()).tools;
  const schema = tools.find((tool) => tool.name === "lambdadb_query_collection").inputSchema;
  const pattern = new RegExp(schema.properties.sort.items.additionalProperties.pattern);
  for (const direction of ["asc", "ASC", "aSc", "desc", "DESC", "dEsC"]) {
    assert.equal(pattern.test(direction), true, `Published schema must accept ${direction}`);
    data(await h.call("query_collection", {
      collectionName: "items", ...query, sort: [{ category: direction }]
    }));
    assert.deepEqual(h.requests.at(-1).body.sort, [{ category: direction }]);
  }
  const acceptedRequests = h.requests.length;
  for (const direction of ["", "ascending", "asc desc", " ASC"]) {
    assert.equal(pattern.test(direction), false);
    const result = await h.call("query_collection", {
      collectionName: "items", ...query, sort: [{ category: direction }]
    });
    assert.equal(result.isError, true);
  }
  assert.equal(h.requests.length, acceptedRequests);
});

test("list uses GET for simple pagination and POST for ref/filter/projection", async (t) => {
  const h = await harness(t, { respond: () => ({ body: { docs, total: 1, isDocsInline: true, nextPageToken: "next" } }) });
  data(await h.call("list_docs", { collectionName: "items", size: 1, pageToken: "previous", includeVectors: true }));
  assert.equal(h.requests[0].method, "GET");
  assert.equal(h.requests[0].url.searchParams.get("pageToken"), "previous");
  const options = { size: 1, pageToken: "next", ref: { kind: "tag", name: "release" },
    filter: { queryString: { query: "category:test" } }, fields: { include: ["title"] },
    includeVectors: false, partitionFilter: { field: "tenant", in: ["test"] } };
  data(await h.call("list_docs", { collectionName: "items", ...options }));
  assert.equal(h.requests[1].method, "POST");
  assert.ok(h.requests[1].url.pathname.endsWith("/docs/list"));
  assert.deepEqual(h.requests[1].body, options);
});

test("list sends consistentRead false like an omitted one, so pages keep one HTTP method", async (t) => {
  const h = await harness(t, { respond: () => ({ body: { docs, total: 1, isDocsInline: true, nextPageToken: "next" } }) });
  for (const pageToken of [undefined, "next"]) {
    const base = { collectionName: "items", size: 1, ...(pageToken ? { pageToken } : {}) };
    data(await h.call("list_docs", base));
    data(await h.call("list_docs", { ...base, consistentRead: false }));
    const [omitted, sentFalse] = h.requests.slice(-2);
    assert.equal(omitted.method, "GET");
    assert.equal(sentFalse.method, omitted.method);
    assert.equal(sentFalse.url.href, omitted.url.href);
    assert.deepEqual(sentFalse.body, omitted.body);
  }
  // With another extended option, false stays out of the POST body as well; true is sent.
  data(await h.call("list_docs", { collectionName: "items", sort: [{ category: "asc" }], consistentRead: false }));
  assert.equal(h.requests.at(-1).method, "POST");
  assert.equal(Object.hasOwn(h.requests.at(-1).body, "consistentRead"), false);
  data(await h.call("list_docs", { collectionName: "items", consistentRead: true }));
  assert.equal(h.requests.at(-1).method, "POST");
  assert.equal(h.requests.at(-1).body.consistentRead, true);
});

// Public contract 9a1f563: List accepts 1 to 4 sort fields (lowercase asc/desc) and consistentRead;
// the server binds a page token to every request condition.
test("list sort and consistentRead reach the POST body unchanged on every page; invalid sorts fail before HTTP", async (t) => {
  const h = await harness(t, { respond: req => req.body?.pageToken === "next" && req.body.sort?.[0]?.category !== "desc"
    ? { status: 400, body: { message: "pageToken does not match the request conditions" } }
    : { body: { docs, total: 1, isDocsInline: true, nextPageToken: "next" } } });
  const tool = (await h.client.listTools()).tools.find(tool => tool.name === "lambdadb_list_docs");
  const validate = new AjvJsonSchemaValidator().getValidator(tool.inputSchema);
  assert.deepEqual([tool.inputSchema.properties.sort.minItems, tool.inputSchema.properties.sort.maxItems], [1, 4]);
  assert.match(tool.inputSchema.properties.pageToken.description, /Repeat every other argument exactly/);
  assert.match(tool.description, /size, sort, consistentRead, filter, fields, partitionFilter, includeVectors and ref/);
  assert.doesNotMatch(tool.description, /no consistentRead/);
  const first = { size: 2, sort: [{ category: "desc" }, { createdAt: "asc" }, { price: "desc" }, { title: "asc" }], consistentRead: true };
  assert.equal(validate({ collectionName: "items", ...first }).valid, true);
  const page = data(await h.call("list_docs", { collectionName: "items", ...first }));
  assert.equal(h.requests.at(-1).method, "POST");
  assert.ok(h.requests.at(-1).url.pathname.endsWith("/docs/list"));
  // The SDK sends its includeVectors default in every POST body, so each page carries the same conditions.
  assert.deepEqual(h.requests.at(-1).body, { includeVectors: false, ...first });
  const next = { ...first, pageToken: page.nextPageToken };
  data(await h.call("list_docs", { collectionName: "items", ...next }));
  assert.deepEqual(h.requests.at(-1).body, { includeVectors: false, ...next });
  for (const options of [{ consistentRead: true }, { sort: [{ category: "asc" }] },
    { ref: { kind: "alias", name: "current" }, consistentRead: true }, { ref: { kind: "tag", name: "release" }, sort: [{ category: "desc" }] }]) {
    assert.equal(validate({ collectionName: "items", ...options }).valid, true, JSON.stringify(options));
    data(await h.call("list_docs", { collectionName: "items", ...options }));
    assert.equal(h.requests.at(-1).method, "POST");
    assert.deepEqual(h.requests.at(-1).body, { includeVectors: false, ...options });
  }
  // A token repeated with a changed condition is the server's HTTP 400, surfaced once without retry.
  const count = h.requests.length;
  const changed = await h.call("list_docs", { collectionName: "items", ...next, sort: [{ category: "asc" }] });
  assert.equal(changed.isError, true);
  assert.match(changed.content[0].text, /pageToken does not match the request conditions/);
  assert.equal(h.requests.length, count + 1);
  for (const sort of [[], Array(5).fill({ category: "asc" }), [{}], [{ category: "asc", title: "desc" }],
    [{ category: "ASC" }], [{ category: "ascending" }], [{ category: null }], null, { category: "asc" }]) {
    const input = { collectionName: "items", sort };
    assert.equal(validate(input).valid, false, JSON.stringify(sort));
    assert.equal((await h.call("list_docs", input)).isError, true, JSON.stringify(sort));
  }
  assert.equal(h.requests.length, count + 1, "Invalid sorts must not reach HTTP");
});

test("upsert and both delete forms preserve branch scope", async (t) => {
  const h = await harness(t, { write: true, respond: () => ({ status: 202, body: { message: "Success" } }) });
  const inputs = [
    ["upsert_docs", { docs: [{ id: "one", title: "Test" }], branch: "dev" }],
    ["delete_docs", { ids: ["one"], branch: "dev", partitionFilter: { field: "tenant", in: ["test"] } }],
    ["delete_docs", { filter: { queryString: { query: "id:one" } }, branch: "dev" }]
  ];
  for (const [name, input] of inputs) {
    data(await h.call(name, { collectionName: "items", ...input }));
    assert.deepEqual(h.requests.at(-1).body, input);
  }
});

test("expanded read limits reach HTTP while facets and collection pagination retain their limits", async (t) => {
  const h = await harness(t, { respond: () => ({ body: { docs: [], total: 0, took: 1, isDocsInline: true } }) });
  const tools = (await h.client.listTools()).tools;
  const ids = Array.from({ length: 1000 }, (_, i) => `doc-${i}`);
  for (const [name, input] of [
    ["query_collection", { size: 1000 }],
    ["list_docs", { size: 1000 }],
    ["list_docs", { size: 1000, fields: { include: ["title"] } }],
    ["fetch_docs", { ids }]
  ]) {
    const schema = tools.find(tool => tool.name === `lambdadb_${name}`).inputSchema;
    const validate = new AjvJsonSchemaValidator().getValidator(schema);
    assert.equal(validate({ collectionName: "items", ...input }).valid, true);
    data(await h.call(name, { collectionName: "items", ...input }));
    const request = h.requests.at(-1);
    if (name === "fetch_docs") assert.deepEqual(request.body.ids, ids);
    else if (request.method === "GET") assert.equal(request.url.searchParams.get("size"), "1000");
    else assert.equal(request.body.size, 1000);
    const invalid = { collectionName: "items", ...input,
      ...(name === "fetch_docs" ? { ids: [...ids, "extra"] } : { size: 1001 }) };
    const accepted = h.requests.length;
    assert.equal(validate(invalid).valid, false);
    assert.equal((await h.call(name, invalid)).isError, true);
    assert.equal(h.requests.length, accepted);
  }
  const accepted = h.requests.length;
  assert.equal((await h.call("list_collections", { size: 101 })).isError, true);
  assert.equal((await h.call("query_collection", { collectionName: "items", facets: { category: { size: 101 } } })).isError, true);
  assert.equal(h.requests.length, accepted);
});

test("invalid and unsupported inputs fail before any HTTP request", async (t) => {
  const h = await harness(t, { write: true });
  const cases = [
    ["create_collection", {}],
    ["create_collection", { indexConfigs: {} }],
    ["create_collection", { indexConfigs: collection.indexConfigs, partitionConfig: { fieldName: "tenant", dataType: "keyword", numPartitions: 1 } }],
    ["create_collection", { indexConfigs: collection.indexConfigs, partitionConfig: { fieldName: "tenant", dataType: "keyword", numPartitions: 1025 } }],
    ["create_collection", { indexConfigs: collection.indexConfigs, snapshotRetentionInDays: 32 }],
    ["create_collection", { indexConfigs: collection.indexConfigs, tags: { invalid: "a:b" } }],
    ["create_collection", { indexConfigs: collection.indexConfigs, tags: { invalid: " " } }],
    ["delete_docs", {}], ["delete_docs", { ids: [] }],
    ["delete_docs", { ids: ["one"], filter: { queryString: { query: "id:one" } } }],
    ["upsert_docs", { docs: [], branch: "dev" }],
    ["upsert_docs", { docs: [{ id: "one" }], branch: "x" }],
    ["upsert_docs", { docs: [{ id: "one" }], ref: { kind: "tag", name: "release" } }],
    ["list_docs", { consistentRead: true, ref: { kind: "tag", name: "release" } }],
    ["list_docs", { sort: [] }],
    ["list_docs", { ref: { kind: "branch", name: "dev", asOf: 1 } }],
    ["fetch_docs", { ids: ["one"], fields: {} }],
    ["query_collection", { ...query, fields: { include: [] } }],
    ["query_collection", { ...query, partitionFilter: { field: "tenant", in: [] } }]
  ];
  for (const [name, input] of cases) {
    assert.equal((await h.call(name, { collectionName: "items", ...input })).isError, true, `${name}: ${JSON.stringify(input)}`);
  }
  assert.equal(h.requests.length, 0);
});

for (const [name, args] of [
  ["query_collection", query], ["fetch_docs", { ids: ["one"] }],
  ["list_docs", {}], ["list_docs", { fields: { include: ["title"] } }]
]) {
  test(`${name} ${JSON.stringify(args)} downloads docsUrl arrays with metadata and no API credentials`, async (t) => {
    for (const payload of [docs, [], { docs }]) {
      const h = await harness(t, { respond: (req) => req.url.pathname === "/download"
        ? { body: payload }
        : { body: { docs: [], total: 1, took: 7, nextPageToken: "next", isDocsInline: false,
          docsUrl: `${req.url.origin}/download?signature=unchanged%2Bvalue` } } });
      const result = data(await h.call(name, { collectionName: "items", ...args }));
      assert.deepEqual(result.docs, Array.isArray(payload) ? payload : docs);
      assert.equal(result.isDocsInline, true);
      assert.equal(result.total, 1);
      if (name === "list_docs") assert.equal(result.nextPageToken, "next");
      else assert.equal(result.took, 7);
      assert.equal(h.requests.length, 2);
      assert.equal(h.requests[0].headers["x-api-key"], "test-secret");
      assert.equal(h.requests[1].url.search, "?signature=unchanged%2Bvalue");
      assert.equal(h.requests[1].headers["x-api-key"], undefined);
      assert.equal(h.requests[1].headers.authorization, undefined);
    }
  });
}

test("download parse failures surface as MCP errors rather than empty success", async (t) => {
  const h = await harness(t, { respond: (req) => req.url.pathname === "/download"
    ? { raw: "{" }
    : { body: { docs: [], total: 1, took: 1, isDocsInline: false, docsUrl: `${req.url.origin}/download` } } });
  const result = await h.call("query_collection", { collectionName: "items", ...query });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /parse documents from URL/);
});

test("SDK authentication failures return MCP tool errors and leave the server usable", async (t) => {
  const h = await harness(t, { respond: () => ({ status: 401, body: { message: "Fixture access denied" } }) });
  const result = await h.call("list_collections");
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /denied|unauthorized|authentication/i);
  assert.ok(!JSON.stringify(result).includes("test-secret"));
  assert.equal((await h.client.listTools()).tools.length, 11);
});

const rerank = { provider: "typesafe", model: "jev-1.13.0", queryText: "  Restore a collection  ", fields: ["title", "metadata.body"] };

test("rerank schema and HTTP preserve omission, nulls, text, criteria order and distinct sizes", async (t) => {
  const h = await harness(t, { respond: () => ({ body: { docs: [], total: 0, took: 1, isDocsInline: true } }) });
  const schema = (await h.client.listTools()).tools.find(tool => tool.name === "lambdadb_query_collection").inputSchema;
  const validate = new AjvJsonSchemaValidator().getValidator(schema);
  for (const input of [
    { rerank }, { ...query, rerank, sort: [] }, { ...query, rerank, size: 0, facets: { category: {} } },
    { ...query, rerank: { ...rerank, fields: ["title", "title"] } },
    { ...query, rerank: { ...rerank, criteria: ["same", "same"] } },
    { ...query, rerank: { ...rerank, weights: [] } }
  ]) assert.equal(validate({ collectionName: "items", ...input }).valid, false, JSON.stringify(input));
  for (const options of [{}, { rerank: null }, { rerank }, { rerank: { ...rerank, candidateSize: null, onFailure: null, criteria: null } },
    { rerank: { ...rerank, candidateSize: 50, onFailure: "returnOriginal", criteria: [" Unrelated. ", "한국어 relevant answer."] } }]) {
    const input = { size: 5, query: { knn: { field: "embedding", vector: [1, 0, 0], k: 20 } }, ...options };
    assert.equal(validate({ collectionName: "items", ...input }).valid, true);
    data(await h.call("query_collection", { collectionName: "items", ...input }));
    assert.deepEqual(h.requests.at(-1).body, JSON.parse(queryCollectionRequestBodyToJSON(input)));
    assert.deepEqual(h.requests.at(-1).body.rerank, options.rerank);
    assert.equal(Object.hasOwn(h.requests.at(-1).body, "rerank"), Object.hasOwn(options, "rerank"));
    assert.equal(h.requests.at(-1).body.query.knn.k, 20);
  }
  data(await h.call("query_collection", { collectionName: "items", size: 0, facets: { category: {} }, rerank: null }));
  assert.equal(h.requests.at(-1).body.rerank, null);
  for (const size of [1, 1000]) {
    const input = { ...query, size, rerank: { ...rerank, candidateSize: size }, facets: { category: {} },
      ref: { kind: "branch", name: "dev" }, consistentRead: true, fields: { include: ["title"] } };
    data(await h.call("query_collection", { collectionName: "items", ...input }));
    assert.deepEqual(h.requests.at(-1).body, JSON.parse(queryCollectionRequestBodyToJSON(input)));
  }
});

test("invalid reranking fails before HTTP, including UTF-8 limits and scoring restrictions", async (t) => {
  const h = await harness(t, { write: true });
  const invalidConfigs = [
    { provider: "jev" }, { model: "other" }, { queryText: "\u3000" }, { queryText: "한".repeat(2731) },
    { fields: [] }, { fields: Array(9).fill("title") }, { fields: ["title", "title"] }, { fields: ["metadata..title"] },
    { candidateSize: 0 }, { candidateSize: 1001 }, { candidateSize: 1.5 }, { candidateSize: 9 },
    { onFailure: "ignore" }, { criteria: [] }, { criteria: ["same", "same"] }, { criteria: ["\u3000", "answer"] },
    { criteria: ["한".repeat(683), "answer"] }, { criteria: Array.from({ length: 5 }, (_, i) => `${i}${"한".repeat(600)}`) },
    { criteria: Array.from({ length: 11 }, (_, i) => `${i}`) },
    ...["weights", "thresholds", "rubricVersion", "rerankScore", "apiKey"].map(key => ({ [key]: "unsupported" }))
  ];
  for (const patch of invalidConfigs) {
    assert.equal((await h.call("query_collection", { collectionName: "items", ...query, rerank: { ...rerank, ...patch } })).isError, true, JSON.stringify(patch));
  }
  for (const input of [
    { rerank }, { ...query, size: 0, facets: { category: {} }, rerank }, { ...query, sort: [], rerank },
    { query: { bool: [{ occur: "FILTER", queryString: { query: "title:test" } }] }, rerank },
    { ...query, rerank, ref: { kind: "tag", name: "release" }, consistentRead: true }
  ]) assert.equal((await h.call("query_collection", { collectionName: "items", ...input })).isError, true);
  assert.equal((await h.call("create_collection", { collectionName: "items", indexConfigs: collection.indexConfigs, rerank })).isError, true);
  assert.equal(h.requests.length, 0);
});

const cohereRerank = { provider: "cohere", model: "rerank-v5.0-fast", queryText: "Restore a collection", fields: ["title"] };

test("Cohere reranking passes schema and HTTP unchanged and rejects criteria or mixed models", async (t) => {
  const h = await harness(t, { respond: () => ({ body: { docs: [], total: 0, took: 1, isDocsInline: true } }) });
  const schema = (await h.client.listTools()).tools.find(tool => tool.name === "lambdadb_query_collection").inputSchema;
  const validate = new AjvJsonSchemaValidator().getValidator(schema);
  for (const options of [{}, { model: "rerank-v5.0-pro" }, { criteria: null, candidateSize: 1000, onFailure: "returnOriginal" }]) {
    const input = { ...query, size: 5, rerank: { ...cohereRerank, ...options } };
    assert.equal(validate({ collectionName: "items", ...input }).valid, true, JSON.stringify(options));
    data(await h.call("query_collection", { collectionName: "items", ...input }));
    assert.deepEqual(h.requests.at(-1).body.rerank, input.rerank);
    assert.deepEqual(h.requests.at(-1).body, JSON.parse(queryCollectionRequestBodyToJSON(input)));
  }
  const accepted = h.requests.length;
  for (const rerank of [
    { ...cohereRerank, criteria: ["Unrelated.", "Relevant."] }, { ...cohereRerank, criteria: [] },
    { ...cohereRerank, model: "jev-1.13.0" }, { ...cohereRerank, model: "rerank-v3.5" },
    { ...cohereRerank, provider: "typesafe" }, { ...cohereRerank, fields: [] }, { ...cohereRerank, candidateSize: 1001 }
  ]) {
    const input = { collectionName: "items", ...query, size: 5, rerank };
    assert.equal(validate(input).valid, false, JSON.stringify(rerank));
    assert.equal((await h.call("query_collection", input)).isError, true, JSON.stringify(rerank));
  }
  assert.equal(h.requests.length, accepted, "Invalid Cohere reranking must fail before HTTP");
});

test("rerank envelopes preserve zero, precision, server order and metadata inline and through docsUrl", async (t) => {
  const rankedDocs = [
    { collection: "items", doc: { id: "second", score: "user data" }, score: 0.80000002, retrievalScore: 0 },
    { collection: "items", doc: { id: "first" }, score: 0.80000002, retrievalScore: 3.251234567 },
    { collection: "items", doc: { id: "zero" }, score: 0, retrievalScore: -0.125 }
  ];
  const baseMetadata = { provider: "typesafe", model: "jev-1.13.0", candidateCount: 3, scoredCount: 3, took: 190 };
  const responses = [
    { docs: rankedDocs, maxScore: 0.80000002, rerank: { ...baseMetadata, status: "applied", resolvedModel: "jev-1.13.0", criteriaVersion: "custom" } },
    { docs: [rankedDocs[2]], maxScore: 0, rerank: { ...baseMetadata, candidateCount: 1, scoredCount: 1, status: "applied", criteriaVersion: "default-relevance-v1" } },
    { docs: [], rerank: { ...baseMetadata, candidateCount: 0, scoredCount: 0, status: "skipped", reason: "noCandidates" } },
    { docs, maxScore: 1, rerank: { ...baseMetadata, scoredCount: 0, status: "fallback", reason: "timeout" } },
    { docs: rankedDocs, maxScore: 0.80000002, rerank: { ...baseMetadata, provider: "cohere", model: "rerank-v5.0-fast", status: "applied", criteriaVersion: "cohere-relevance-v1" } },
    { docs, maxScore: 1 }
  ];
  for (const response of responses) for (const download of [false, true]) for (const search of [query, { query: bayesian }]) {
    const wire = { took: 210, total: response.docs.length, isDocsInline: true, ...response };
    const h = await harness(t, { respond: req => req.url.pathname === "/download" ? { body: response.docs }
      : { body: download ? { ...wire, docs: [], isDocsInline: false, docsUrl: `${req.url.origin}/download` } : wire } });
    const result = data(await h.call("query_collection", { collectionName: "items", ...search, ...(response.rerank ? { rerank } : search.query.bayesian ? { candidateSize: 30 } : {}) }));
    assert.deepEqual(result, { ...wire, ...(download ? { docsUrl: `${h.baseUrl}/download` } : {}) });
    assert.equal(h.requests.length, download ? 2 : 1, "Reuse the SDK download exactly once");
    if (download) {
      assert.equal(h.requests[1].headers["x-api-key"], undefined);
      assert.equal(h.requests[1].headers.authorization, undefined);
    }
  }
});

test("returnOriginal does not hide service or hydration errors", async (t) => {
  for (const download of [false, true]) {
    const h = await harness(t, { respond: req => !download || req.url.pathname === "/download"
      ? { status: 400, body: { message: "Invalid candidate text" } }
      : { body: { docs: [], total: 1, took: 1, isDocsInline: false, docsUrl: `${req.url.origin}/download` } } });
    assert.equal((await h.call("query_collection", { collectionName: "items", ...query, rerank: { ...rerank, onFailure: "returnOriginal" } })).isError, true);
    assert.equal(h.requests.length, download ? 2 : 1);
  }
});

test("Bayesian and adjacent free-form queries preserve budgets, options and rerank defaults", async (t) => {
  const h = await harness(t, { respond: () => ({ body: { docs, total: 1, took: 1, isDocsInline: true } }) });
  const tool = (await h.client.listTools()).tools.find(tool => tool.name === "lambdadb_query_collection");
  const validate = new AjvJsonSchemaValidator().getValidator(tool.inputSchema);
  assert.match(tool.inputSchema.properties.query.description, /exactly two/);
  assert.match(tool.inputSchema.properties.candidateSize.description, /rerank.candidateSize/);
  const inputs = [
    { query: bayesian, size: 1, candidateSize: 1 },
    { query: bayesian, size: 1000, candidateSize: 1000 },
    { query: bayesian, candidateSize: 30 },
    { query: bayesian, size: 2, candidateSize: 30, rerank: null },
    { query: { bayesian: [{ bool: [lexical] }, vector] }, size: 2, candidateSize: 30,
      ref: { kind: "branch", name: "dev" }, consistentRead: true, includeVectors: true,
      fields: { include: ["id", "title"] }, partitionFilter: { field: "tenant", in: ["test"] } },
    ...[rerank, { ...rerank, candidateSize: null }, { ...rerank, candidateSize: 30 }]
      .map(rerank => ({ query: bayesian, size: 2, rerank })),
    ...[lexical, vector, { knn: { field: "embedding", queryText: "restore", k: 30 } },
      ...["rrf", "mm", "l2"].map(method => ({ [method]: [lexical, vector] })),
      { futureQuery: { option: true } }].map(query => ({ query }))
  ];
  for (const input of inputs) {
    assert.equal(validate({ collectionName: "items", ...input }).valid, true);
    data(await h.call("query_collection", { collectionName: "items", ...input }));
    // Fixed expectations, independent of the SDK serializer under test.
    assert.deepEqual(h.requests.at(-1).body, { consistentRead: false, includeVectors: false, ...input });
  }
  const accepted = h.requests.length;
  for (const candidateSize of [null, 1.5, "30", true]) {
    const input = { collectionName: "items", query: bayesian, candidateSize };
    assert.equal(validate(input).valid, false);
    assert.equal((await h.call("query_collection", input)).isError, true);
  }
  assert.equal(h.requests.length, accepted);
});

test("subquery scores are requested as given and returned unchanged inline, through docsUrl and with rerank", async (t) => {
  const scoredDocs = [
    { collection: "items", doc: { id: "both" }, score: 0.99144, subqueryScores: [2.392891234567, 0.69587] },
    { collection: "items", doc: { id: "vector" }, score: 0.89231, subqueryScores: [null, 0.61234] },
    { collection: "items", doc: { id: "zero" }, score: 0.5, subqueryScores: [0, null] }
  ];
  const wire = { docs: scoredDocs, total: 3, took: 1, maxScore: 0.99144, isDocsInline: true };
  const h = await harness(t, { respond: () => ({ body: wire }) });
  const tool = (await h.client.listTools()).tools.find(tool => tool.name === "lambdadb_query_collection");
  const validate = new AjvJsonSchemaValidator().getValidator(tool.inputSchema);
  assert.match(tool.inputSchema.properties.includeSubqueryScores.description, /subqueryScores.*null/);
  for (const method of ["rrf", "bayesian", "mm", "l2"]) {
    for (const options of [{ includeSubqueryScores: true }, { includeSubqueryScores: false }, { includeSubqueryScores: null }, {}]) {
      const input = { query: { [method]: [lexical, vector] }, ...(method === "bayesian" ? { candidateSize: 30 } : {}), ...options };
      assert.equal(validate({ collectionName: "items", ...input }).valid, true);
      assert.deepEqual(data(await h.call("query_collection", { collectionName: "items", ...input })), wire);
      assert.deepEqual(h.requests.at(-1).body, { consistentRead: false, includeVectors: false, ...input });
    }
  }
  const accepted = h.requests.length;
  for (const includeSubqueryScores of ["true", 1, [true]]) {
    const input = { collectionName: "items", query: bayesian, candidateSize: 30, includeSubqueryScores };
    assert.equal(validate(input).valid, false);
    assert.equal((await h.call("query_collection", input)).isError, true);
  }
  assert.equal(h.requests.length, accepted);

  const reranked = { ...wire, docs: scoredDocs.map(hit => ({ ...hit, retrievalScore: 0.25 })),
    rerank: { provider: "typesafe", model: "jev-1.13.0", status: "applied", candidateCount: 3, scoredCount: 3, took: 1, criteriaVersion: "default-relevance-v1" } };
  const fallback = { ...wire, rerank: { provider: "typesafe", model: "jev-1.13.0", status: "fallback", reason: "timeout", candidateCount: 3, scoredCount: 0, took: 1 } };
  for (const [response, options] of [[wire, { candidateSize: 30 }], [reranked, { rerank }], [fallback, { rerank }]]) for (const download of [false, true]) {
    const scored = await harness(t, { respond: req => req.url.pathname === "/download" ? { body: response.docs }
      : { body: download ? { ...response, docs: [], isDocsInline: false, docsUrl: `${req.url.origin}/download` } : response } });
    const result = data(await scored.call("query_collection", { collectionName: "items", query: bayesian, includeSubqueryScores: true, ...options }));
    assert.deepEqual(result.docs, response.docs);
    assert.equal(scored.requests.length, download ? 2 : 1);
  }

  const rejected = await harness(t, { respond: () => ({ status: 400, body: { message: "Requires a hybrid query" } }) });
  const failure = await rejected.call("query_collection", { collectionName: "items", query: lexical, includeSubqueryScores: true });
  assert.equal(failure.isError, true);
  assert.match(failure.content[0].text, /Requires a hybrid query/);
  assert.equal(rejected.requests[0].body.includeSubqueryScores, true, "The server owns the query type rule");
});

test("Bayesian semantic rejection stays server-owned and service failures remain MCP errors", async (t) => {
  const h = await harness(t, { respond: () => ({ status: 400, body: { message: "Invalid Bayesian contract" } }) });
  const invalid = [
    ...[[], [lexical], [lexical, vector, lexical], [{ ...lexical, boost: 1 }, vector],
      [lexical, { ...vector, boost: 1 }], [{ bool: [{ bool: [{ ...lexical, boost: 1 }] }] }, vector],
      ...["bayesian", "rrf", "mm", "l2"].map(method => [{ [method]: [lexical, vector] }, vector])]
      .map(children => ({ query: { bayesian: children }, size: 2, candidateSize: 30 })),
    { query: { bool: [bayesian] }, candidateSize: 30 },
    { query: bayesian },
    ...[0, -1, 1001, 1].map(candidateSize => ({ query: bayesian, size: 2, candidateSize })),
    { query: bayesian, candidateSize: 30, rerank },
    ...[lexical, vector, ...["rrf", "mm", "l2"].map(method => ({ [method]: [lexical, vector] }))]
      .map(query => ({ query, candidateSize: 30 }))
  ];
  for (const input of invalid) {
    const result = await h.call("query_collection", { collectionName: "items", ...input });
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /Invalid Bayesian contract/);
    assert.deepEqual(h.requests.at(-1).body, { consistentRead: false, includeVectors: false, ...input });
  }
  assert.equal(h.requests.length, invalid.length, "MCP must not replace service semantic validation");
  for (const status of [401, 403, 422]) {
    const failure = await harness(t, { respond: () => ({ status, body: { message: `Service failure ${status}` } }) });
    const result = await failure.call("query_collection", { collectionName: "items", query: bayesian,
      rerank: { ...rerank, onFailure: "returnOriginal" } });
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, new RegExp(`Service failure ${status}`));
    assert.ok(!JSON.stringify(result).includes("test-secret"));
  }
});

const embedding = { provider: "openai", model: "text-embedding-3-small", sourceField: "title" };

test("SDK rejects unsupported vector dimensions and similarities in requests and collection metadata", async (t) => {
  const invalidOptions = [
    { dimensions: 63, similarity: "cosine" },
    { dimensions: 4097, similarity: "cosine" },
    { dimensions: 64.5, similarity: "cosine" },
    { dimensions: 64, similarity: "dot_product" },
    { dimensions: 64, similarity: "max_inner_product" }
  ];
  const h = await harness(t, { write: true });
  for (const options of invalidOptions) {
    for (const field of [
      { type: "vector", ...options },
      { type: "vector", embedding: { ...embedding, ...options } }
    ]) {
      assert.equal((await h.call("create_collection", {
        collectionName: "items", indexConfigs: { embedding: field }
      })).isError, true);
    }
  }
  assert.equal(h.requests.length, 0, "Invalid vector options must fail before HTTP");
  const metadata = await harness(t, { respond: () => ({ body: { collection: {
    ...collection, indexConfigs: { embedding: { type: "vector", dimensions: 2, similarity: "cosine" } }
  } } }) });
  assert.equal((await metadata.call("get_collection", { collectionName: "items" })).isError, true);
  assert.equal(metadata.requests.length, 1, "Invalid stored metadata must surface as an MCP error");
});

test("native, legacy and caller-provided vector configurations preserve explicit inputs and metadata", async (t) => {
  const h = await harness(t, { write: true, respond: req => req.method === "POST"
    ? { status: 201, body: { collection: created } }
    : { body: { collection: { ...collection, indexConfigs: {
      title: { type: "text" }, embedding: { type: "vector", managedEmbedding: true,
        embedding: { ...embedding, dimensions: 1536, similarity: "cosine" } }
    } } } } });
  const tool = (await h.client.listTools()).tools.find(tool => tool.name === "lambdadb_create_collection");
  assert.match(tool.inputSchema.properties.indexConfigs.description, /managedEmbedding: false/);
  const validate = new AjvJsonSchemaValidator().getValidator(tool.inputSchema);
  for (const field of [
    { type: "vector", embedding },
    { type: "vector", embedding: { ...embedding, dimensions: 512, similarity: "euclidean" } },
    { type: "vector", managedEmbedding: true, embedding },
    { type: "vector", dimensions: 64, similarity: "cosine" },
    { type: "vector", managedEmbedding: false, dimensions: 4096, similarity: "euclidean" },
    { type: "object", objectIndexConfigs: { embedding: { type: "vector", embedding } } }
  ]) {
    const input = { collectionName: "items", indexConfigs: { title: { type: "text" }, embedding: field } };
    assert.equal(validate(input).valid, true);
    data(await h.call("create_collection", input));
    assert.deepEqual(h.requests.at(-1).body, input);
  }
  const result = data(await h.call("get_collection", { collectionName: "items" }));
  assert.deepEqual(result.collection.indexConfigs.embedding, { type: "vector", managedEmbedding: true,
    embedding: { ...embedding, dimensions: 1536, similarity: "cosine" } });
});

test("SDK rejects contradictory native vectors and missing provider/model without HTTP", async (t) => {
  const h = await harness(t, { write: true });
  for (const field of [
    { type: "vector", managedEmbedding: false, embedding },
    ...[undefined, true].flatMap(flag => [
      { type: "vector", ...(flag ? { managedEmbedding: flag } : {}), embedding, dimensions: 1536 },
      { type: "vector", ...(flag ? { managedEmbedding: flag } : {}), embedding, similarity: "cosine" }
    ]),
    ...["provider", "model", "sourceField"].map(key => ({ type: "vector",
      embedding: Object.fromEntries(Object.entries(embedding).filter(([name]) => name !== key)) })),
    { type: "vector", managedEmbedding: true }
  ]) {
    const result = await h.call("create_collection", { collectionName: "items", indexConfigs: { embedding: field } });
    assert.equal(result.isError, true);
  }
  assert.equal(h.requests.length, 0);
});

test("native embedding sources and Cohere configs reach HTTP unchanged; stored metadata and id round-trip", async (t) => {
  const textSources = [{ field: "title", type: "text" }];
  const cohere = { provider: "cohere", model: "embed-v5.0-fast", sources: [{ field: "product.description", type: "text" }, { field: "product.images", type: "image" }] };
  const stored = { title: { type: "text" }, id: { type: "keyword" },
    embedding: { type: "vector", embedding: { ...cohere, sourceField: null, dimensions: 256, similarity: "cosine" } } };
  const h = await harness(t, { write: true, respond: req => req.method === "POST"
    ? { status: 201, body: { collection: created } }
    : { body: { collection: { ...collection, indexConfigs: stored } } } });
  const tool = (await h.client.listTools()).tools.find(tool => tool.name === "lambdadb_create_collection");
  assert.match(tool.inputSchema.properties.indexConfigs.description, /sources/);
  assert.match(tool.description, /cohere/);
  const validate = new AjvJsonSchemaValidator().getValidator(tool.inputSchema);
  for (const embedding of [
    { provider: "openai", model: "text-embedding-3-small", sources: textSources },
    { provider: "openai", model: "text-embedding-3-small", sourceField: null, sources: textSources },
    { provider: "openai", model: "text-embedding-3-small", sourceField: "title", sources: null },
    { ...cohere, dimensions: 256, similarity: "cosine" },
    { provider: "cohere", model: "embed-v5.0-fast", sourceField: "title" }
  ]) {
    const input = { collectionName: "items", indexConfigs: { title: { type: "text" }, embedding: { type: "vector", embedding } } };
    assert.equal(validate(input).valid, true);
    data(await h.call("create_collection", input));
    assert.deepEqual(h.requests.at(-1).body, input);
  }
  // The server-managed id field returned in metadata may be sent back unchanged.
  const fetched = data(await h.call("get_collection", { collectionName: "items" }));
  const { sourceField: _, ...withoutSourceField } = stored.embedding.embedding;
  assert.deepEqual(fetched.collection.indexConfigs, { ...stored, embedding: { type: "vector", embedding: withoutSourceField } });
  const roundTrip = { collectionName: "items", indexConfigs: fetched.collection.indexConfigs };
  data(await h.call("create_collection", roundTrip));
  assert.deepEqual(h.requests.at(-1).body, roundTrip);
  const accepted = h.requests.length;
  for (const embedding of [
    { ...cohere, sourceField: "title" }, { provider: "cohere", model: "embed-v5.0-fast" },
    { provider: "cohere", model: "embed-v5.0-fast", sourceField: null, sources: null },
    { ...cohere, sources: [] }, { ...cohere, sources: Array.from({ length: 17 }, (_, i) => ({ field: `f${i}`, type: "text" })) },
    { ...cohere, sources: [{ field: "title", type: "audio" }] }, { ...cohere, sources: [{ field: "title", type: "text", weight: 1 }] },
    { ...cohere, provider: "voyage" }
  ]) {
    const result = await h.call("create_collection", { collectionName: "items", indexConfigs: { embedding: { type: "vector", embedding } } });
    assert.equal(result.isError, true, JSON.stringify(embedding));
  }
  assert.equal(h.requests.length, accepted, "Invalid embedding sources must fail before HTTP");
});

// Public contract 1.3.0: every ref carries indexConfigs; branches and tags also carry numDocs and dataUpdatedAt.
const refSchema = { title: { type: "text", description: "Product title" }, category: { type: "keyword" } };
const branchFixture = {
  name: "candidate", parentBranch: { branchId: "branch-main", name: "main" },
  headSnapshot: { snapshotId: "snapshot-one", snapshotCommittedAt: timestamp },
  parentSnapshot: { snapshotId: "snapshot-one", snapshotCommittedAt: timestamp },
  numDocs: 3, dataUpdatedAt: timestamp, indexConfigs: refSchema, createdAt: timestamp
};
const tagFixture = {
  name: "release", snapshotId: "snapshot-one", snapshotCommittedAt: timestamp,
  numDocs: 3, dataUpdatedAt: timestamp, indexConfigs: refSchema, createdAt: timestamp
};
const aliasFixture = {
  aliasId: "alias-one", aliasName: "serving", targetKind: "TAG", targetName: "release",
  targetId: "tag-one", aliasRevision: 2, dangling: false, indexConfigs: refSchema, createdAt: timestamp
};
const refKinds = [["branch", "branches", branchFixture], ["tag", "tags", tagFixture], ["alias", "aliases", aliasFixture]];

test("read-only connections expose ref discovery and reject every mutation", async t => {
  const h = await harness(t, { respond: req => ({ body:
    req.url.pathname.endsWith("/branches") ? { branches: [branchFixture] } :
    req.url.pathname.endsWith("/tags") ? { tags: [tagFixture] } : { aliases: [aliasFixture] }
  }) });
  for (const [plural, fixture] of [["branches", branchFixture], ["tags", tagFixture], ["aliases", aliasFixture]]) {
    const result = data(await h.call(`list_${plural}`, { collectionName: "items" }));
    assert.equal(result[plural][0].createdAt, new Date(timestamp).toISOString());
    assert.equal(result[plural][0].name ?? result[plural][0].aliasName, fixture.name ?? fixture.aliasName);
    const request = h.requests.at(-1);
    assert.equal(request.method, "GET");
    assert.equal(request.url.pathname, `/projects/test/collections/items/${plural}`);
  }
  const write = await harness(t, { write: true });
  const reads = new Set((await h.client.listTools()).tools.map(tool => tool.name));
  for (const tool of (await write.client.listTools()).tools.filter(tool => !reads.has(tool.name))) {
    const rejected = await h.client.callTool({ name: tool.name, arguments: {} });
    assert.equal(rejected.isError, true, tool.name);
    assert.match(rejected.content[0].text, /not found/i, tool.name);
  }
  assert.equal(h.requests.length, 3);
});

test("version lifecycle tools preserve source, target, paths and snapshot metadata", async t => {
  const h = await harness(t, { write: true, respond: req => {
    if (req.method === "DELETE") return { body: { message: "Deleted" } };
    const key = req.url.pathname.endsWith("/branches") ? "branch" : req.url.pathname.endsWith("/tags") ? "tag" : "alias";
    return { status: req.method === "POST" ? 201 : 200, body: {
      [key]: key === "branch" ? branchFixture : key === "tag" ? tagFixture : aliasFixture
    } };
  } });
  const cases = [
    ["create_branch", { branchName: "candidate" }, "POST", "/branches"],
    ["create_branch", { branchName: "candidate", source: { kind: "branch", name: "main", asOf: timestamp } }, "POST", "/branches"],
    ["create_branch", { branchName: "candidate", source: { kind: "tag", name: "release" } }, "POST", "/branches"],
    ["create_tag", { tagName: "release" }, "POST", "/tags"],
    ["create_tag", { tagName: "release", source: { kind: "branch", name: "candidate", asOf: timestamp } }, "POST", "/tags"],
    ["create_tag", { tagName: "release", source: { kind: "tag", name: "previous" } }, "POST", "/tags"],
    ["create_alias", { aliasName: "serving", target: { kind: "branch", name: "candidate" } }, "POST", "/aliases"],
    ["retarget_alias", { aliasName: "serving", target: { kind: "tag", name: "release" } }, "PATCH", "/aliases/serving"],
    ["delete_branch", { branchName: "candidate" }, "DELETE", "/branches/candidate"],
    ["delete_tag", { tagName: "release" }, "DELETE", "/tags/release"],
    ["delete_alias", { aliasName: "serving" }, "DELETE", "/aliases/serving"]
  ];
  for (const [tool, args, method, path] of cases) {
    const result = data(await h.call(tool, { collectionName: "items", ...args }));
    const request = h.requests.at(-1);
    assert.equal(request.method, method);
    assert.equal(request.url.pathname, `/projects/test/collections/items${path}`);
    assert.deepEqual(request.body, method === "DELETE" ? undefined : method === "PATCH" ? { target: args.target } : args);
    if (result.branch) {
      assert.equal(result.branch.headSnapshot.snapshotId, "snapshot-one");
      assert.equal(result.branch.parentSnapshot.snapshotCommittedAt, new Date(timestamp).toISOString());
      assert.deepEqual(result.branch.parentBranch, branchFixture.parentBranch);
    }
    if (result.tag) assert.equal(result.tag.snapshotCommittedAt, new Date(timestamp).toISOString());
    if (result.alias) assert.equal(result.alias.aliasRevision, 2);
    const ref = result.branch ?? result.tag ?? result.alias;
    if (ref) assert.deepEqual(ref.indexConfigs, refSchema, tool);
    if (ref && !result.alias) {
      assert.equal(ref.numDocs, 3, tool);
      assert.equal(ref.dataUpdatedAt, new Date(timestamp).toISOString(), tool);
    }
  }
  const tool = (await h.client.listTools()).tools.find(tool => tool.name === "lambdadb_create_branch");
  assert.match(tool.inputSchema.properties.source.description, /asOf is valid only with a branch source/);
});

test("single ref reads use their own paths and pass schemas, statistics and null states through", async t => {
  // A branch created from a tag has no parent; an empty branch has no head or data timestamp.
  const wire = {
    branch: { ...branchFixture, parentBranch: null, headSnapshot: null, parentSnapshot: null, numDocs: 0, dataUpdatedAt: null },
    tag: tagFixture,
    alias: { ...aliasFixture, dangling: true, indexConfigs: null }
  };
  const h = await harness(t, { respond: req => {
    const [plural, name] = req.url.pathname.split("/").slice(-2);
    if (name === "ghost") return { status: 404, body: { message: `Ref ghost not found in ${plural}` } };
    const kind = refKinds.find(([, candidate]) => candidate === plural)[0];
    return { body: { [kind]: wire[kind] } };
  } });
  for (const [kind, plural, fixture] of refKinds) {
    const result = data(await h.call(`get_${kind}`, { collectionName: "items", [`${kind}Name`]: fixture.name ?? fixture.aliasName }));
    const request = h.requests.at(-1);
    assert.equal(request.method, "GET");
    assert.equal(request.url.pathname, `/projects/test/collections/items/${plural}/${fixture.name ?? fixture.aliasName}`);
    assert.equal(request.url.search, "");
    assert.deepEqual(result[kind], { ...wire[kind], createdAt: new Date(timestamp).toISOString(),
      ...(kind === "tag" ? { snapshotCommittedAt: new Date(timestamp).toISOString(), dataUpdatedAt: new Date(timestamp).toISOString() } : {}) });
    const missing = await h.call(`get_${kind}`, { collectionName: "items", [`${kind}Name`]: "ghost" });
    assert.equal(missing.content[0].text,
      `Ref ghost not found in ${plural}. Check the name with lambdadb_list_branches, lambdadb_list_tags, or lambdadb_list_aliases.`);
    const count = h.requests.length;
    for (const args of [{}, { [`${kind}Name`]: "x" }, { [`${kind}Name`]: "valid-name", ref: { kind, name: "valid-name" } }]) {
      assert.equal((await h.call(`get_${kind}`, { collectionName: "items", ...args })).isError, true, JSON.stringify(args));
    }
    assert.equal(h.requests.length, count);
  }
});

test("ref listings request one page and return nextPageToken only when the server sends one", async t => {
  const h = await harness(t, { respond: req => {
    const plural = req.url.pathname.split("/").at(-1);
    const fixture = refKinds.find(([, candidate]) => candidate === plural)[2];
    return req.url.searchParams.has("pageToken") ? { body: { [plural]: [] } } : { body: { [plural]: [fixture], nextPageToken: "next" } };
  } });
  const tools = (await h.client.listTools()).tools;
  for (const [, plural] of refKinds) {
    const schema = tools.find(tool => tool.name === `lambdadb_list_${plural}`).inputSchema;
    assert.deepEqual([schema.properties.size.minimum, schema.properties.size.maximum], [1, 100]);
    const first = data(await h.call(`list_${plural}`, { collectionName: "items" }));
    assert.equal(h.requests.at(-1).url.search, "", "Unset paging inputs stay off the wire");
    assert.equal(first.nextPageToken, "next");
    assert.equal(first[plural].length, 1);
    const last = data(await h.call(`list_${plural}`, { collectionName: "items", size: 100, pageToken: first.nextPageToken }));
    assert.equal(h.requests.at(-1).url.pathname, `/projects/test/collections/items/${plural}`);
    assert.equal(h.requests.at(-1).url.search, "?pageToken=next&size=100");
    assert.deepEqual(last, { [plural]: [] });
    const count = h.requests.length;
    for (const args of [{ size: 0 }, { size: 101 }, { size: 1.5 }, { pageToken: 1 }, { limit: 5 }]) {
      assert.equal((await h.call(`list_${plural}`, { collectionName: "items", ...args })).isError, true, JSON.stringify(args));
    }
    assert.equal(h.requests.length, count, "One call is one page; invalid paging never reaches HTTP");
  }
});

test("update_branch sends indexConfigs only to the branch route and maps service errors", async t => {
  const messages = { 400: "serving is not a branch", 404: "Branch ghost not found", 409: "Schema update conflict" };
  const h = await harness(t, { write: true, respond: req => {
    const status = { release: 400, ghost: 404, busy: 409 }[req.url.pathname.split("/").at(-1)];
    return status ? { status, body: { message: messages[status] } } : { body: { branch: { ...branchFixture, indexConfigs: req.body.indexConfigs } } };
  } });
  const tool = (await h.client.listTools()).tools.find(tool => tool.name === "lambdadb_update_branch");
  assert.deepEqual(tool.inputSchema.required.sort(), ["branchName", "collectionName", "indexConfigs"]);
  assert.deepEqual(Object.keys(tool.inputSchema.properties).sort(), ["branchName", "collectionName", "indexConfigs"]);
  assert.deepEqual(tool.inputSchema.properties.indexConfigs.additionalProperties,
    (await h.client.listTools()).tools.find(tool => tool.name === "lambdadb_update_collection").inputSchema.properties.indexConfigs.additionalProperties);
  const indexConfigs = { ...refSchema, title: { type: "text", description: "" }, category: { type: "keyword", description: null },
    extra: { type: "object", objectIndexConfigs: { brand: { type: "keyword", description: "Manufacturer" } } } };
  for (const branchName of ["candidate", "main"]) {
    const result = data(await h.call("update_branch", { collectionName: "items", branchName, indexConfigs }));
    assert.equal(h.requests.at(-1).method, "PATCH");
    assert.equal(h.requests.at(-1).url.pathname, `/projects/test/collections/items/branches/${branchName}`);
    assert.deepEqual(h.requests.at(-1).body, { indexConfigs });
    assert.deepEqual(Object.keys(result.branch.indexConfigs), Object.keys(indexConfigs));
    assert.equal(result.branch.numDocs, 3);
  }
  for (const [branchName, status] of [["release", 400], ["ghost", 404], ["busy", 409]]) {
    const count = h.requests.length;
    const result = await h.call("update_branch", { collectionName: "items", branchName, indexConfigs });
    assert.equal(result.isError, true);
    assert.ok(result.content[0].text.includes(messages[status]), result.content[0].text);
    assert.equal(h.requests.length, count + 1, "No retry or fallback write");
  }
  const count = h.requests.length;
  for (const args of [{}, { indexConfigs: {} }, { indexConfigs: null }, { indexConfigs, description: "Not a branch setting" },
    { indexConfigs: { title: { type: "text", description: "x".repeat(256) } } }, { indexConfigs: { title: { type: "bogus" } } }]) {
    assert.equal((await h.call("update_branch", { collectionName: "items", branchName: "candidate", ...args })).isError, true, JSON.stringify(args));
  }
  assert.equal((await h.call("update_branch", { collectionName: "items", indexConfigs })).isError, true);
  assert.equal(h.requests.length, count);
  const read = await harness(t);
  const rejected = await read.call("update_branch", { collectionName: "items", branchName: "candidate", indexConfigs });
  assert.match(rejected.content[0].text, /not found/i);
  assert.equal(read.requests.length, 0);
});

// Public contract 9a1f563: rollback returns the new head, or headSnapshot null for a tag without a published snapshot.
test("rollback_branch posts the tag once, reports a null head and never retries", async t => {
  const failures = { ghost: [404, "Tag ghost not found"], busy: [409, "Concurrent rollback replaced the write stream"],
    flaky: [503, "Service unavailable"], broken: [500, "Internal server error"] };
  const h = await harness(t, { write: true, respond: req => {
    const failure = failures[req.body.tag];
    if (failure) return { status: failure[0], body: { message: failure[1] } };
    return { body: { branchId: "branch-candidate", headSnapshot: req.body.tag === "pending"
      ? null : { snapshotId: "rollback-snapshot", snapshotCommittedAt: timestamp } } };
  } });
  const tool = (await h.client.listTools()).tools.find(tool => tool.name === "lambdadb_rollback_branch");
  assert.deepEqual(tool.annotations, { destructiveHint: true, openWorldHint: false });
  assert.deepEqual(tool.inputSchema.required.sort(), ["branchName", "collectionName", "tagName"]);
  assert.match(tool.description, /confirm with the user first/);
  assert.match(tool.description, /headSnapshot is null/);
  assert.match(tool.description, /Never repeat a call/);
  const published = await h.call("rollback_branch", { collectionName: "items", branchName: "candidate", tagName: "release" });
  assert.ok(published.content[0].text.startsWith("Branch candidate rolled back to tag release; headSnapshot is its new head.\n\n"));
  assert.deepEqual(data(published), { branchId: "branch-candidate",
    headSnapshot: { snapshotId: "rollback-snapshot", snapshotCommittedAt: new Date(timestamp).toISOString() } });
  assert.equal(h.requests.at(-1).method, "POST");
  assert.equal(h.requests.at(-1).url.pathname, "/projects/test/collections/items/branches/candidate/rollback");
  assert.deepEqual(h.requests.at(-1).body, { tag: "release" });
  const pending = await h.call("rollback_branch", { collectionName: "items", branchName: "candidate", tagName: "pending" });
  assert.deepEqual(data(pending), { branchId: "branch-candidate", headSnapshot: null });
  assert.match(pending.content[0].text, /^Branch candidate rolled back to tag pending, which has no published snapshot yet: .* consistentRead on branch candidate\.\n\n/);
  for (const [tag, [, message]] of Object.entries(failures)) {
    const count = h.requests.length;
    const result = await h.call("rollback_branch", { collectionName: "items", branchName: "candidate", tagName: tag });
    assert.equal(result.isError, true, tag);
    assert.ok(result.content[0].text.includes(message), result.content[0].text);
    assert.equal(h.requests.length, count + 1, `A failed rollback (${tag}) must not be retried`);
  }
  const count = h.requests.length;
  // The SDK body field tag is not a tool input.
  for (const args of [{}, { branchName: "candidate" }, { tagName: "release" }, { branchName: "candidate", tagName: "x" },
    { branchName: "candidate", tagName: { kind: "tag", name: "release" } }, { branchName: "../main", tagName: "release" },
    { branchName: "candidate", tagName: "release", asOf: timestamp }, { branchName: "candidate", tag: "release" }]) {
    assert.equal((await h.call("rollback_branch", { collectionName: "items", ...args })).isError, true, JSON.stringify(args));
  }
  assert.equal(h.requests.length, count);
  const read = await harness(t);
  const rejected = await read.call("rollback_branch", { collectionName: "items", branchName: "candidate", tagName: "release" });
  assert.match(rejected.content[0].text, /not found/i);
  assert.equal(read.requests.length, 0);
});

test("tags without a published snapshot keep explicit nulls in create, get and list results", async t => {
  const unpublished = { ...tagFixture, snapshotId: null, snapshotCommittedAt: null, dataUpdatedAt: null, numDocs: 0 };
  const h = await harness(t, { write: true, respond: req => ({ status: req.method === "POST" ? 201 : 200,
    body: req.url.pathname.endsWith("/tags") && req.method === "GET" ? { tags: [unpublished, tagFixture] } : { tag: unpublished } }) });
  const expected = { ...unpublished, createdAt: new Date(timestamp).toISOString() };
  assert.deepEqual(data(await h.call("create_tag", { collectionName: "items", tagName: "release", source: { kind: "branch", name: "candidate" } })).tag, expected);
  assert.deepEqual(data(await h.call("get_tag", { collectionName: "items", tagName: "release" })).tag, expected);
  const listed = data(await h.call("list_tags", { collectionName: "items" })).tags;
  assert.deepEqual(listed[0], expected);
  assert.equal(listed[1].snapshotCommittedAt, new Date(timestamp).toISOString());
  const tools = (await h.client.listTools()).tools;
  for (const name of ["lambdadb_create_tag", "lambdadb_get_tag", "lambdadb_list_tags"]) {
    assert.match(tools.find(tool => tool.name === name).description, /snapshotId, snapshotCommittedAt and dataUpdatedAt/, name);
  }
});

test("invalid lifecycle selectors fail before HTTP and cannot fall back to main", async t => {
  const h = await harness(t, { write: true });
  const cases = [
    ["create_branch", { branchName: "new", source: { kind: "tag", name: "release", asOf: timestamp } }],
    ["create_branch", { branchName: "new", source: { kind: "alias", name: "serving" } }],
    ["create_branch", { branchName: "new", source: { kind: "branch", name: "main", asOf: "yesterday" } }],
    ["create_branch", { branchName: "new", source: { kind: "branch", name: "main", asOf: 1.5 } }],
    ["create_tag", { tagName: "new", source: { kind: "alias", name: "serving" } }],
    ["create_tag", { tagName: "new", source: { kind: "tag", name: "release", asOf: timestamp } }],
    ["create_alias", { aliasName: "new", target: { kind: "alias", name: "serving" } }],
    ["retarget_alias", { aliasName: "serving", target: { kind: "branch", name: "main", asOf: timestamp } }],
    ["delete_branch", { branchName: "../main" }],
    ["delete_tag", { tagName: "release", ref: { kind: "branch", name: "main" } }],
    ["list_aliases", { branch: "main" }]
  ];
  for (const [tool, args] of cases) {
    assert.equal((await h.call(tool, { collectionName: "items", ...args })).isError, true, tool);
  }
  assert.equal(h.requests.length, 0);
});

test("index field descriptions pass create, update, schemas and collection reads unchanged", async t => {
  const described = {
    title: { type: "text", description: "Product title" },
    category: { type: "keyword" },
    metadata: { type: "object", description: "Free-form attributes", objectIndexConfigs: {
      brand: { type: "keyword", description: "Manufacturer" }, sku: { type: "keyword" }
    } }
  };
  const h = await harness(t, { write: true, respond: req => ({
    status: req.method === "POST" ? 201 : 200,
    body: { collection: req.method === "POST" ? created : { ...collection, indexConfigs: described } }
  }) });
  const tools = (await h.client.listTools()).tools;
  for (const [name, nullable] of [["lambdadb_create_collection", false], ["lambdadb_update_collection", true]]) {
    const field = tools.find(tool => tool.name === name).inputSchema.properties.indexConfigs.additionalProperties;
    for (const schema of [field.properties.description, field.properties.objectIndexConfigs.additionalProperties.properties.description]) {
      const string = nullable ? schema.anyOf.find(option => option.type === "string") : schema;
      assert.equal(string.maxLength, 255);
      assert.equal(nullable, Boolean(schema.anyOf?.some(option => option.type === "null")));
    }
  }
  // Omitted descriptions stay off the wire; nested children travel unchanged.
  data(await h.call("create_collection", { collectionName: "items", indexConfigs: described }));
  assert.deepEqual(h.requests.at(-1).body.indexConfigs, described);
  assert.equal(Object.hasOwn(h.requests.at(-1).body.indexConfigs.category, "description"), false);
  assert.equal(Object.hasOwn(h.requests.at(-1).body.indexConfigs.metadata.objectIndexConfigs.sku, "description"), false);
  // A description-only change keeps the field otherwise unchanged; null keeps and "" clears the stored value.
  const changes = { title: { type: "text", description: "" }, category: { type: "keyword", description: null },
    metadata: { type: "object", objectIndexConfigs: { brand: { type: "keyword", description: "" }, sku: { type: "keyword", description: null } } } };
  data(await h.call("update_collection", { collectionName: "items", indexConfigs: changes }));
  assert.equal(h.requests.at(-1).method, "PATCH");
  assert.deepEqual(h.requests.at(-1).body, { indexConfigs: changes });
  const fetched = data(await h.call("get_collection", { collectionName: "items" }));
  assert.deepEqual(fetched.collection.indexConfigs, described);
  const count = h.requests.length;
  const long = "x".repeat(256);
  for (const [name, indexConfigs] of [
    ["create_collection", { title: { type: "text", description: long } }],
    ["create_collection", { metadata: { type: "object", objectIndexConfigs: { brand: { type: "keyword", description: long } } } }],
    ["create_collection", { title: { type: "text", description: null } }],
    ["update_collection", { title: { type: "text", description: long } }],
    ["update_collection", { metadata: { type: "object", objectIndexConfigs: { brand: { type: "keyword", description: long } } } }]
  ]) {
    const result = await h.call(name, { collectionName: "items", indexConfigs });
    assert.equal(result.isError, true, `${name}: ${JSON.stringify(indexConfigs)}`);
    assert.match(result.content[0].text, /description/);
  }
  assert.equal(h.requests.length, count);
});

// Public contract a94d851: substringIndex on text fields, set only at creation, and the substring clause.
test("substring indexes survive creation, ref reads and schema updates built from a read", async t => {
  const substringSchema = {
    subject: { type: "text", analyzers: ["english"], substringIndex: true },
    body: { type: "text", analyzers: [], substringIndex: true },
    status: { type: "keyword" },
    metadata: { type: "object", objectIndexConfigs: { note: { type: "text", substringIndex: true } } }
  };
  const h = await harness(t, { write: true, respond: req => {
    const [plural, name] = req.url.pathname.split("/").slice(-2);
    if (req.method === "PATCH") {
      return req.body.indexConfigs.added?.substringIndex
        ? { status: 400, body: { message: "'substringIndex' can only be enabled when the collection is created" } }
        : { body: { branch: { ...branchFixture, indexConfigs: req.body.indexConfigs } } };
    }
    if (req.method === "POST" || name === "items") return { status: req.method === "POST" ? 201 : 200, body: { collection: { ...collection, indexConfigs: substringSchema } } };
    const [kind, , fixture] = refKinds.find(([, candidate]) => candidate === plural);
    return { body: { [kind]: { ...fixture, indexConfigs: substringSchema } } };
  } });
  const created = data(await h.call("create_collection", { collectionName: "items", indexConfigs: substringSchema }));
  assert.deepEqual(h.requests.at(-1).body.indexConfigs, substringSchema);
  assert.deepEqual(created.collection.indexConfigs, substringSchema);
  assert.deepEqual(data(await h.call("get_collection", { collectionName: "items" })).collection.indexConfigs, substringSchema);
  for (const [kind, , fixture] of refKinds) {
    const read = data(await h.call(`get_${kind}`, { collectionName: "items", [`${kind}Name`]: fixture.name ?? fixture.aliasName }));
    assert.deepEqual(read[kind].indexConfigs, substringSchema, kind);
  }
  // Sending a read schema back unchanged keeps substringIndex; a new field enabling it is the server's HTTP 400.
  const widened = { ...substringSchema, reviewed: { type: "boolean" } };
  data(await h.call("update_branch", { collectionName: "items", branchName: "candidate", indexConfigs: widened }));
  assert.deepEqual(h.requests.at(-1).body, { indexConfigs: widened });
  const added = await h.call("update_branch", { collectionName: "items", branchName: "candidate",
    indexConfigs: { ...substringSchema, added: { type: "text", substringIndex: true } } });
  assert.equal(added.isError, true);
  assert.match(added.content[0].text, /'substringIndex' can only be enabled when the collection is created/);
});

test("substring clauses reach query, list and delete unchanged; a page token keeps a short page from ending the list", async t => {
  const substring = { substring: { field: "body", value: "Order #A-1024", ignoreCase: true } };
  const h = await harness(t, { write: true, respond: req => {
    if (req.url.pathname.endsWith("/docs/list")) {
      return { body: { docs: [], total: 0, isDocsInline: true, ...(req.body.pageToken ? {} : { nextPageToken: "next" }) } };
    }
    if (req.url.pathname.endsWith("/query")) return { body: { docs, total: 1, took: 1, isDocsInline: true } };
    return { status: 202, body: { message: "Accepted" } };
  } });
  const tools = (await h.client.listTools()).tools;
  for (const name of ["lambdadb_query_collection", "lambdadb_create_collection"]) {
    assert.match(JSON.stringify(tools.find(tool => tool.name === name)), /substringIndex: true/, name);
  }
  const queries = [
    { bool: [{ ...substring, occur: "filter" }, { queryString: { query: "status:open" }, occur: "filter" }] },
    { knn: { field: "embedding", queryVector: [1, 0], k: 10, filter: substring } }
  ];
  for (const query of queries) {
    data(await h.call("query_collection", { collectionName: "items", query }));
    assert.deepEqual(h.requests.at(-1).body.query, query);
  }
  const first = await h.call("list_docs", { collectionName: "items", size: 100, filter: substring });
  assert.deepEqual(h.requests.at(-1).body.filter, substring);
  assert.deepEqual(data(first), { docs: [], total: 0, isDocsInline: true, nextPageToken: "next" });
  assert.match(first.content[0].text, /^Documents listed successfully\. More documents may follow, even after a short or empty page/);
  const last = await h.call("list_docs", { collectionName: "items", size: 100, filter: substring, pageToken: "next" });
  assert.equal(last.content[0].text.split("\n\n")[0], "Documents listed successfully.");
  data(await h.call("delete_docs", { collectionName: "items", filter: substring, branch: "dev" }));
  assert.deepEqual(h.requests.at(-1).body, { filter: substring, branch: "dev" });
});

test("collection settings and document patches retain explicit payloads; collection deletion is distinct", async t => {
  const h = await harness(t, { write: true, respond: req => req.method === "PATCH"
    ? { body: { collection } } : { status: req.method === "POST" ? 202 : 200, body: { message: "Accepted" } } });
  const changes = { description: "", tags: {}, snapshotRetentionInDays: 7, indexConfigs: { extra: { type: "keyword" } } };
  data(await h.call("update_collection", { collectionName: "items", ...changes }));
  assert.equal(h.requests[0].method, "PATCH");
  // Deprecated indexConfigs still travels on the collection route unchanged.
  assert.equal(h.requests[0].url.pathname, "/projects/test/collections/items");
  assert.deepEqual(h.requests[0].body, changes);
  const update = (await h.client.listTools()).tools.find(tool => tool.name === "lambdadb_update_collection");
  assert.match(update.description, /deprecated in favour of lambdadb_update_branch/);
  assert.match(update.inputSchema.properties.indexConfigs.description, /^Deprecated: use lambdadb_update_branch/);
  const unchanged = { description: "Kept", tags: null, snapshotRetentionInDays: null };
  data(await h.call("update_collection", { collectionName: "items", ...unchanged }));
  assert.deepEqual(h.requests[1].body, unchanged);
  for (const branch of [undefined, "candidate"]) {
    const patch = { docs: [{ id: "one", nested: { value: "changed" }, values: [] }], ...(branch ? { branch } : {}) };
    const result = await h.call("update_docs", { collectionName: "items", ...patch });
    data(result);
    assert.ok(result.content[0].text.startsWith(`Document updates accepted. Read the result back with lambdadb_fetch_docs using consistentRead on branch ${branch ?? "main"}.\n\n`), result.content[0].text);
    assert.equal(h.requests.at(-1).method, "POST");
    assert.equal(h.requests.at(-1).url.pathname, "/projects/test/collections/items/docs/update");
    assert.deepEqual(h.requests.at(-1).body, patch);
  }
  data(await h.call("delete_collection", { collectionName: "items" }));
  assert.equal(h.requests.at(-1).method, "DELETE");
  assert.equal(h.requests.at(-1).url.pathname, "/projects/test/collections/items");
  const count = h.requests.length;
  for (const args of [{}, { indexConfigs: {} }, { snapshotRetentionInDays: 0 }, { partitionConfig: {} },
    { tags: null, snapshotRetentionInDays: null }]) {
    assert.equal((await h.call("update_collection", { collectionName: "items", ...args })).isError, true);
  }
  assert.equal((await h.call("update_docs", { collectionName: "items", docs: [{ id: "one" }], ref: { kind: "tag", name: "release" } })).isError, true);
  assert.equal((await h.call("update_docs", { collectionName: "items", docs: [{ title: "no id" }] })).isError, true);
  assert.equal((await h.call("create_branch", { collectionName: "items", branchName: "candidate", source: { kind: "branch", name: "main", asOf: 1_789_600_000 } })).isError, true);
  assert.equal(h.requests.length, count);
});

test("catalog conflicts and missing documents remain tool errors without fallback writes", async t => {
  const h = await harness(t, { write: true, respond: req => ({ status: req.url.pathname.endsWith("/docs/update") ? 404 : 409,
    body: { message: req.url.pathname.endsWith("/docs/update") ? "Document not found" : "Target is still referenced" } }) });
  for (const [tool, args, message] of [
    ["delete_branch", { branchName: "candidate" }, "Target is still referenced"],
    ["delete_tag", { tagName: "release" }, "Target is still referenced"],
    ["retarget_alias", { aliasName: "serving", target: { kind: "tag", name: "release" } }, "Target is still referenced"],
    ["update_docs", { docs: [{ id: "missing", value: 1 }] }, "Document not found"]
  ]) {
    const count = h.requests.length;
    const result = await h.call(tool, { collectionName: "items", ...args });
    assert.equal(result.isError, true);
    assert.ok(result.content[0].text.includes(message));
    assert.equal(h.requests.length, count + 1);
  }
});

test("bulk workflow forwards signed headers without credentials and finalizes only successful uploads", async t => {
  for (const failure of [false, true]) {
    const h = await harness(t, { write: true, respond: req => {
      if (req.method === "GET") return { body: {
        url: `${req.url.origin}/upload`, type: "application/json", httpMethod: "PUT", objectKey: "upload-one",
        sizeLimitBytes: 200 * 1024 * 1024, headers: { "if-none-match": "*" }
      } };
      if (req.method === "PUT") return { status: failure ? 412 : 200, body: { message: failure ? "Already uploaded" : "Uploaded" } };
      return { status: 202, body: { message: "Accepted" } };
    } });
    const documents = [{ id: "one", title: "Bulk memory", embedding: [0.5, 0.5] }];
    const result = await h.call("bulk_upsert_docs", { collectionName: "items", docs: documents, branch: "candidate" });
    assert.equal(h.requests[0].url.pathname, "/projects/test/collections/items/docs/bulk-upsert");
    assert.equal(h.requests[0].url.searchParams.get("branch"), "candidate");
    assert.equal(h.requests[0].headers["x-api-key"], "test-secret");
    assert.equal(h.requests[1].method, "PUT");
    assert.equal(h.requests[1].headers["if-none-match"], "*");
    assert.equal(h.requests[1].headers["content-type"], "application/json");
    assert.equal(h.requests[1].headers["x-api-key"], undefined);
    assert.deepEqual(h.requests[1].body, { docs: documents });
    if (failure) {
      assert.equal(result.isError, true);
      assert.equal(h.requests.length, 2, "Do not retry the upload or finalize a failed upload");
    } else {
      data(result);
      assert.ok(result.content[0].text.startsWith("Bulk import accepted. Documents become visible after indexing completes.\n\n"), result.content[0].text);
      assert.equal(h.requests.length, 3);
      assert.equal(h.requests[2].method, "POST");
      assert.deepEqual(h.requests[2].body, { objectKey: "upload-one", type: "application/json", branch: "candidate" });
    }
  }
});

test("validation and lookup errors are actionable and results are compact", async t => {
  const h = await harness(t, { write: true, respond: req => req.url.pathname.endsWith("/collections/missing")
    ? { status: 404, body: { message: "Collection missing not found" } }
    : req.url.pathname.endsWith("/branches/ghost") ? { status: 404, body: { message: "Branch ghost not found" } }
    : { body: { collection } } });
  const bogus = await h.call("create_collection", { collectionName: "items", indexConfigs: { title: { type: "bogus" } } });
  assert.equal(bogus.isError, true);
  assert.match(bogus.content[0].text, /^Input validation failed:\n- indexConfigs\.title\.type: expected one of "text", .*got "bogus"$/s);
  assert.doesNotMatch(bogus.content[0].text, /unionErrors|"code"/);
  const vector = await h.call("create_collection", { collectionName: "items", indexConfigs: { embedding: { type: "vector", dimensions: 3, similarity: "cosine" } } });
  assert.match(vector.content[0].text, /^Input validation failed:\n- indexConfigs\.embedding\.dimensions: /);
  assert.ok(vector.content[0].text.split("\n").length <= 3, vector.content[0].text);
  const empty = await h.call("update_collection", { collectionName: "items" });
  assert.equal(empty.content[0].text, "Input validation failed:\n- input: At least one non-null collection field must be provided");
  const missing = await h.call("get_collection", { collectionName: "missing" });
  assert.equal(missing.content[0].text, "Collection missing not found. Check the collection name with lambdadb_list_collections.");
  const ghost = await h.call("delete_branch", { collectionName: "items", branchName: "ghost" });
  assert.equal(ghost.content[0].text, "Branch ghost not found. Check the name with lambdadb_list_branches, lambdadb_list_tags, or lambdadb_list_aliases.");
  assert.match((await h.call("query_collection", { collectionName: "items", sort: [{ a: "up" }] })).content[0].text, /Sort direction must be 'asc' or 'desc'/);
  assert.match((await h.call("get_collection", { collectionName: "x" })).content[0].text, /3–52 letters, digits, underscores, or hyphens/);
  const fetched = await h.call("get_collection", { collectionName: "items" });
  assert.deepEqual(data(fetched).collection.indexConfigs, collection.indexConfigs);
  assert.ok(!fetched.content[0].text.includes("\n  "), "results are compact JSON");
});
