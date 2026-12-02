import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { ResourceNotFoundError } from "@functional-systems/lambdadb";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { getEnvConfig } from "../../dist/config/env.js";
import { createLambdaDBClient } from "../../dist/lambdadb/client.js";
import { createServer } from "../../dist/server/createServer.js";

// SDK errors can contain authenticated requests; never emit those objects.
function safeError(error) {
  if (error instanceof assert.AssertionError) return error;
  return new Error(`${error?.name ?? "Error"}; HTTP ${error?.statusCode ?? "unavailable"}`);
}

async function eventually(operation, label, timeoutMs = 300_000) {
  const started = Date.now();
  while (!(await operation())) {
    assert.ok(Date.now() - started < timeoutMs, `Timed out: ${label}`);
    await delay(2_000);
  }
  console.info(`[live] ${label}: PASS (${Math.round((Date.now() - started) / 1000)}s)`);
}

// Explicitly invoked only. Creates one owned collection and deletes it in finally.
// No environment values, presigned URLs, or document payloads are logged.
test("live MCP analyzers, facets, metadata, writes, refs, docsUrl arrays, and cleanup", { timeout: 900_000 }, async () => {
  assert.equal(process.env.LAMBDADB_RUN_LIVE_TESTS, "1", "Live smoke requires explicit opt-in");
  const config = getEnvConfig();
  assert.equal(process.env.LAMBDADB_LIVE_CONFIRM_PROJECT, config.projectName,
    "Explicitly confirm the designated development project before live writes");
  assert.equal(config.enableWriteTools, true, "Live smoke requires LAMBDADB_MCP_ENABLE_WRITE_TOOLS=true");
  const collectionName = `mcp-smoke-${randomUUID()}`;
  const sdk = createLambdaDBClient(config);
  const collection = sdk.collection(collectionName);
  const server = createServer(config);
  const client = new Client({ name: "mcp-live-smoke", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  let created = false;
  let deleted = false;
  let trace = [];
  let docsUrl;
  let downloadCount = 0;
  const originalFetch = globalThis.fetch;

  // Observe real HTTP without injecting a separate client into production tools.
  globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    const isDownload = docsUrl !== undefined && request.url === docsUrl;
    if (isDownload) {
      assert.equal(request.method, "GET");
      for (const header of ["x-api-key", "authorization"]) {
        assert.ok(!request.headers.has(header), `Download must not forward ${header}`);
      }
    }
    const response = await originalFetch(request, {
      signal: AbortSignal.any([request.signal, AbortSignal.timeout(30_000)])
    });
    if (isDownload) {
      assert.equal(response.status, 200);
      assert.ok(Array.isArray(await response.clone().json()), "docsUrl must return a top-level array");
      downloadCount++;
    } else {
      const path = new URL(request.url).pathname;
      trace.push({ method: request.method, status: response.status, path });
      if (request.method === "POST" && path.endsWith("/collections") && response.status === 201) created = true;
      if (response.ok && response.headers.get("content-type")?.includes("application/json")) {
        const body = await response.clone().json();
        if (body.isDocsInline === false && body.docsUrl) docsUrl = body.docsUrl;
      }
    }
    return response;
  };

  async function call(name, args = {}) {
    trace = [];
    docsUrl = undefined;
    downloadCount = 0;
    const result = await client.callTool({ name: `lambdadb_${name}`, arguments: args }, undefined, { timeout: 60_000 });
    assert.notEqual(result.isError, true, `MCP tool ${name} must succeed`);
    return JSON.parse(result.content[0].text.split("\n\n").slice(1).join("\n\n"));
  }
  const scoped = (name, args = {}) => call(name, { collectionName, ...args });
  const fields = { include: ["id", "marker"] };
  const query = { query: { queryString: { query: "*:*" } }, size: 2 };
  const ids = ["offload-1", "offload-2"];
  const analyzers = ["standard", "english", "korean", "japanese", "chinese", "cjk", "arabic", "french",
    "german", "hindi", "indonesian", "italian", "portuguese", "russian", "spanish", "turkish",
    "armenian", "basque", "bengali", "brazilian", "bulgarian", "catalan", "czech", "danish", "dutch",
    "estonian", "finnish", "galician", "greek", "hungarian", "irish", "latvian", "lithuanian", "norwegian",
    "persian", "romanian", "serbian", "sorani", "swedish", "thai", "simple", "whitespace", "stop", "keyword",
    "pattern", "fingerprint", "nepali", "tamil", "telugu"];
  const categories = ["shared", "shared", ...Array.from({ length: 12 }, (_, i) => `bucket-${i}`)];
  const markerFacets = { marker: { buckets: [{ value: "offload", count: 2 }] } };
  const payload = "x".repeat(3 * 1024 * 1024);
  const digest = (value) => createHash("sha256").update(value).digest("hex");

  try {
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    assert.equal((await client.listTools()).tools.length, 27);
    await call("list_collections", { size: 1 });
    console.info("[live] Project List and write opt-in: PASS");
    const made = await scoped("create_collection", {
      indexConfigs: {
        marker: { type: "keyword" }, category: { type: "keyword" },
        title: { type: "text", analyzers },
        code: { type: "text", analyzers: [], substringIndex: true },
        metadata: { type: "object", objectIndexConfigs: { category: { type: "keyword" } } }
      }, description: "MCP live contract smoke",
      tags: { purpose: "mcp-smoke" }, snapshotRetentionInDays: 1
    });
    assert.ok(trace.some((entry) => entry.status === 201));
    assert.equal(made.collection.collectionName, collectionName);
    assert.equal(made.collection.defaultBranchName, "main");
    assert.ok(Number.isFinite(Date.parse(made.collection.createdAt)));
    console.info(`[live] Created ${collectionName}; HTTP 201: PASS`);
    const metadata = await scoped("get_collection");
    assert.equal(metadata.collection.tags.purpose, "mcp-smoke");
    assert.equal(metadata.collection.snapshotRetentionInDays, 1);
    assert.deepEqual(metadata.collection.indexConfigs.title.analyzers, analyzers);
    assert.deepEqual(metadata.collection.indexConfigs.code, { type: "text", analyzers: [], substringIndex: true });
    let pageToken;
    let found = false;
    do {
      const page = await call("list_collections", { size: 100, ...(pageToken ? { pageToken } : {}) });
      found = page.collections.some((item) => item.collectionName === collectionName);
      pageToken = page.nextPageToken;
    } while (!found && pageToken);
    assert.ok(found, "Created collection must appear in List");
    console.info("[live] List/Get metadata and ISO timestamps: PASS");

    // Each write is below the request limit; combined results exceed the offload threshold.
    for (const id of ids) {
      await scoped("upsert_docs", { docs: [{ id, marker: "offload", payload, category: categories,
        metadata: { category: "nested" }, code: `Order #A-${id}`, title: "Hello 안녕하세요 你好 Bonjour" }] });
      assert.ok(trace.some((entry) => entry.status === 202));
    }
    await eventually(async () => {
      const result = await scoped("fetch_docs", { ids, fields, consistentRead: true });
      return result.docs.length === 2;
    }, "main pending-write Fetch", 90_000);
    await eventually(async () => {
      const result = await scoped("list_docs", { size: 2, fields });
      return result.docs.length === 2;
    }, "main committed List");

    for (const consistentRead of [false, true]) {
      for (const bucketOptions of [{}, { size: null }, { size: 100 }]) {
        const result = await scoped("query_collection", {
          size: 0, consistentRead, facets: { marker: {}, category: bucketOptions, "metadata.category": { size: 1 } }
        });
        assert.deepEqual(result.docs, []);
        assert.equal(result.total, 0);
        assert.deepEqual(result.facets.marker, markerFacets.marker);
        assert.deepEqual(result.facets["metadata.category"], { buckets: [{ value: "nested", count: 2 }] });
        assert.equal(result.facets.category.buckets.length, bucketOptions.size === 100 ? 13 : 10);
        assert.ok(result.facets.category.buckets.every(bucket => bucket.count === 2), "Array duplicates count once per document");
      }
    }
    const matchAll = await scoped("query_collection", { size: 2, fields });
    assert.deepEqual(matchAll.docs.map(({ doc }) => doc.id).sort(), ids);
    const filtered = await scoped("query_collection", {
      query: { queryString: { query: "marker:offload" } }, size: 1, fields, facets: { marker: {} }
    });
    assert.equal(filtered.docs.length, 1);
    assert.deepEqual(filtered.facets, markerFacets, "Counts include all matches, beyond document size");
    for (const input of [{ size: 0 }, { size: 0, facets: {} }, { facets: { marker: { size: 0 } } },
      { facets: Object.fromEntries(["a", "b", "c", "d", "e", "f"].map(key => [key, {}])) }]) {
      trace = [];
      const invalid = await client.callTool({ name: "lambdadb_query_collection", arguments: { collectionName, ...input } });
      assert.equal(invalid.isError, true);
      assert.equal(trace.length, 0);
    }
    console.info("[live] 49 analyzers, match-all, facet-only, document+facet, default/null/explicit bucket size, arrays, dotted paths, invalid requests: PASS");

    for (const [name, args] of [
      ["query_collection", { ...query, facets: { marker: {} } }], ["fetch_docs", { ids }],
      ["list_docs", { size: 2 }], ["list_docs", { size: 2, fields: { include: ["id", "payload"] } }]
    ]) {
      const result = await scoped(name, args);
      assert.ok(docsUrl !== undefined, `${name} must actually offload`);
      assert.equal(downloadCount, 1);
      assert.equal(result.isDocsInline, true);
      assert.equal(result.total, 2);
      if (name === "query_collection") assert.deepEqual(result.facets, markerFacets);
      assert.deepEqual(result.docs.map(({ doc }) => doc.id).sort(), ids);
      for (const { doc } of result.docs) {
        assert.equal(doc.payload.length, payload.length);
        assert.equal(digest(doc.payload), digest(payload));
      }
      console.info(`[live] ${name}${args.fields ? " extended" : ""}: docsUrl array, full payload, credential isolation PASS`);
    }
    const firstPage = await scoped("list_docs", { size: 1, fields });
    assert.ok(firstPage.nextPageToken);
    const secondPage = await scoped("list_docs", { size: 1, fields, pageToken: firstPage.nextPageToken });
    assert.deepEqual([...firstPage.docs, ...secondPage.docs].map(({ doc }) => doc.id).sort(), ids);
    await scoped("list_docs", { fields, filter: { queryString: { query: "marker:offload" } } });
    await scoped("query_collection", { ...query, fields, sort: [{ marker: "ASC" }] });
    console.info("[live] Pagination, queryString filter, uppercase sort: PASS");
    // Contract a94d851: a filter-only text field with a substring index, matched literally and without case.
    const substring = { substring: { field: "code", value: "order #a-offload", ignoreCase: true } };
    const substringHits = await scoped("query_collection", { size: 2, fields, query: { bool: [{ ...substring, occur: "filter" }] } });
    assert.deepEqual(substringHits.docs.map(({ doc }) => doc.id).sort(), ids);
    const substringListed = [];
    let substringToken;
    do {
      const page = await scoped("list_docs", { size: 1, fields, filter: substring, ...(substringToken ? { pageToken: substringToken } : {}) });
      substringListed.push(...page.docs.map(({ doc }) => doc.id));
      substringToken = page.nextPageToken;
    } while (substringToken);
    assert.deepEqual(substringListed.sort(), ids);
    const caseSensitive = await scoped("query_collection", { size: 2, fields, query: { substring: { ...substring.substring, ignoreCase: false } } });
    assert.equal(caseSensitive.docs.length, 0);
    console.info("[live] Substring index metadata, query and paged list filter: PASS");
    // Contract 9a1f563: sorted, consistent listing; a page token is bound to the request conditions.
    const sortedList = { size: 1, fields, sort: [{ marker: "asc" }], consistentRead: true };
    const sortedFirst = await scoped("list_docs", sortedList);
    assert.equal(trace[0].method, "POST");
    assert.ok(sortedFirst.nextPageToken);
    const sortedSecond = await scoped("list_docs", { ...sortedList, pageToken: sortedFirst.nextPageToken });
    // Equal sort values fall back to ascending document ID order.
    assert.deepEqual([...sortedFirst.docs, ...sortedSecond.docs].map(({ doc }) => doc.id), ids);
    trace = [];
    const changedToken = await client.callTool({ name: "lambdadb_list_docs", arguments: {
      collectionName, ...sortedList, sort: [{ marker: "desc" }], pageToken: sortedFirst.nextPageToken } });
    assert.equal(changedToken.isError, true, "A page token repeated with another sort must fail");
    assert.ok(trace.some(entry => entry.status === 400));
    console.info("[live] Sorted consistent List pages and page-token condition binding: PASS");

    await scoped("create_branch", { branchName: "candidate" });
    await scoped("create_tag", { tagName: "release" });
    await scoped("create_alias", { aliasName: "current", target: { kind: "tag", name: "release" } });
    assert.ok((await scoped("list_branches")).branches.some(ref => ref.name === "candidate"));
    assert.ok((await scoped("list_tags")).tags.some(ref => ref.name === "release"));
    assert.ok((await scoped("list_aliases")).aliases.some(ref => ref.aliasName === "current"));
    // Contract 1.3.0: single ref reads, one-page listings, a branch-owned schema and a branch from a tag.
    const mainBranch = (await scoped("get_branch", { branchName: "main" })).branch;
    assert.deepEqual(mainBranch.indexConfigs, metadata.collection.indexConfigs);
    const candidate = (await scoped("get_branch", { branchName: "candidate" })).branch;
    assert.equal(candidate.parentBranch.name, "main");
    assert.deepEqual(candidate.indexConfigs, mainBranch.indexConfigs);
    const release = (await scoped("get_tag", { tagName: "release" })).tag;
    assert.equal(typeof release.numDocs, "number");
    assert.deepEqual(release.indexConfigs, mainBranch.indexConfigs);
    const current = (await scoped("get_alias", { aliasName: "current" })).alias;
    assert.equal(current.targetName, "release");
    assert.deepEqual(current.indexConfigs, mainBranch.indexConfigs);
    const firstRefs = await scoped("list_branches", { size: 1 });
    assert.deepEqual(firstRefs.branches.map(ref => ref.name), ["candidate"]);
    const secondRefs = await scoped("list_branches", { size: 1, pageToken: firstRefs.nextPageToken });
    assert.deepEqual(secondRefs.branches.map(ref => ref.name), ["main"]);
    assert.equal(secondRefs.nextPageToken, undefined);
    const widened = await scoped("update_branch", {
      branchName: "candidate", indexConfigs: { ...candidate.indexConfigs, reviewed: { type: "boolean" } }
    });
    assert.equal(widened.branch.indexConfigs.reviewed.type, "boolean");
    assert.equal(widened.branch.indexConfigs.code.substringIndex, true, "A schema read back unchanged keeps substringIndex");
    trace = [];
    const lateSubstring = await client.callTool({ name: "lambdadb_update_branch", arguments: { collectionName,
      branchName: "candidate", indexConfigs: { ...widened.branch.indexConfigs, late: { type: "text", substringIndex: true } } } });
    assert.equal(lateSubstring.isError, true, "A schema update cannot add a substring index");
    assert.ok(trace.some(entry => entry.status === 400));
    assert.match(lateSubstring.content[0].text, /'substringIndex' can only be enabled when the collection is created/);
    assert.equal((await scoped("get_branch", { branchName: "main" })).branch.indexConfigs.reviewed, undefined);
    assert.equal((await scoped("get_collection")).collection.indexConfigs.reviewed, undefined);
    const fromTag = await scoped("create_branch", { branchName: "from-release", source: { kind: "tag", name: "release" } });
    assert.equal(fromTag.branch.parentBranch, null);
    assert.deepEqual(fromTag.branch.indexConfigs, release.indexConfigs);
    await scoped("delete_branch", { branchName: "from-release" });
    console.info("[live] Single ref reads, paged ref listings, branch schema update, branch from a tag: PASS");
    for (const ref of [
      { kind: "branch", name: "candidate" }, { kind: "tag", name: "release" }, { kind: "alias", name: "current" }
    ]) {
      for (const [name, args] of [["query_collection", query], ["fetch_docs", { ids }], ["list_docs", { size: 2 }]]) {
        const result = await scoped(name, { ...args, fields, ref });
        assert.deepEqual(result.docs.map(({ doc }) => doc.id).sort(), ids);
      }
      const faceted = await scoped("query_collection", { size: 0, facets: { marker: {} }, ref });
      assert.deepEqual(faceted.docs, []);
      assert.deepEqual(faceted.facets, markerFacets);
      // Ref-only List exercises the SDK GET path rather than the extended POST path.
      const page = await scoped("list_docs", { size: 1, ref });
      assert.equal(page.docs.length, 1);
      assert.equal(trace[0].method, "GET");
    }
    console.info("[live] Branch/Tag/Alias Query, Fetch, and both List paths: PASS");
    await scoped("upsert_docs", { branch: "candidate", docs: [{ id: "branch-only", marker: "branch" }] });
    await eventually(async () => {
      const result = await scoped("fetch_docs", { ids: ["branch-only"], ref: { kind: "branch", name: "candidate" }, consistentRead: true });
      return result.docs.length === 1;
    }, "branch write visibility", 90_000);
    await eventually(async () => {
      const result = await scoped("list_docs", { size: 10, fields, ref: { kind: "branch", name: "candidate" }, consistentRead: true });
      return result.docs.some(({ doc }) => doc.id === "branch-only");
    }, "branch pending-write List with consistentRead", 90_000);
    await scoped("update_docs", { branch: "candidate", docs: [{ id: "branch-only", title: "Updated memory" }] });
    await eventually(async () => {
      const result = await scoped("fetch_docs", { ids: ["branch-only"], ref: { kind: "branch", name: "candidate" }, consistentRead: true });
      if (result.docs[0]?.doc.title !== "Updated memory") return false;
      assert.equal(result.docs[0].doc.marker, "branch");
      return true;
    }, "partial update preserves omitted fields", 90_000);
    const main = await scoped("fetch_docs", { ids: ["branch-only"], consistentRead: true });
    assert.equal(main.docs.length, 0);
    await scoped("delete_docs", { branch: "candidate", ids: ["branch-only"] });
    await eventually(async () => {
      const result = await scoped("fetch_docs", { ids: ["branch-only"], ref: { kind: "branch", name: "candidate" }, consistentRead: true });
      return result.docs.length === 0;
    }, "branch delete visibility", 90_000);
    await scoped("bulk_upsert_docs", { branch: "candidate", docs: [{ id: "bulk-only", marker: "bulk" }] });
    await eventually(async () => {
      const result = await scoped("fetch_docs", { ids: ["bulk-only"], ref: { kind: "branch", name: "candidate" } });
      return result.docs.length === 1;
    }, "bulk committed visibility");
    const retargeted = await scoped("retarget_alias", { aliasName: "current", target: { kind: "branch", name: "candidate" } });
    assert.equal(retargeted.alias.targetName, "candidate");
    assert.equal((await scoped("fetch_docs", { ids: ["bulk-only"], ref: { kind: "alias", name: "current" } })).docs.length, 1);
    // Rollback restores the tag's data and schema; release was created from a published snapshot.
    const rolledBack = await scoped("rollback_branch", { branchName: "candidate", tagName: "release" });
    assert.equal(typeof rolledBack.branchId, "string");
    assert.equal(typeof rolledBack.headSnapshot?.snapshotId, "string");
    await eventually(async () => {
      const result = await scoped("fetch_docs", { ids: [...ids, "bulk-only"], fields, ref: { kind: "branch", name: "candidate" }, consistentRead: true });
      return result.docs.map(({ doc }) => doc.id).sort().join() === ids.join();
    }, "branch rollback to a tag", 90_000);
    assert.deepEqual((await scoped("get_branch", { branchName: "candidate" })).branch.indexConfigs, release.indexConfigs);
    await scoped("delete_alias", { aliasName: "current" });
    await scoped("delete_tag", { tagName: "release" });
    await scoped("delete_branch", { branchName: "candidate" });
    assert.equal((await scoped("list_aliases")).aliases.length, 0);
    assert.equal((await scoped("list_tags")).tags.length, 0);
    assert.deepEqual((await scoped("list_branches")).branches.map(ref => ref.name), ["main"]);
    const configured = await scoped("update_collection", { description: "Updated MCP smoke", tags: {} });
    assert.equal(configured.collection.description, "Updated MCP smoke");
    assert.deepEqual(configured.collection.tags ?? {}, {});
    console.info("[live] Ref lifecycle, branch rollback, partial update, bulk ingestion and collection settings: PASS");
    await scoped("delete_docs", { branch: "main", filter: { queryString: { query: "marker:offload" } } });
    assert.ok(trace.some((entry) => entry.status === 202));
    console.info("[live] Branch write isolation, delete by IDs, delete by filter HTTP 202: PASS");
    await scoped("delete_collection");
    deleted = true;
    console.info("[live] Collection deletion through MCP: PASS");
  } catch (error) {
    throw safeError(error);
  } finally {
    try {
      if (created) {
        // Cleanup must not depend on the MCP session under test still working.
        if (!deleted) {
          await collection.delete({ timeoutMs: 30_000 }).catch((error) => {
            if (!(error instanceof ResourceNotFoundError)) throw error;
          });
        }
        await eventually(async () => {
          const result = await collection.getSafe({ timeoutMs: 30_000 });
          if (result.ok) return false;
          if (!(result.error instanceof ResourceNotFoundError)) throw result.error;
          return true;
        }, "collection absence after cleanup", 60_000);
        console.info(`[live] Deleted ${collectionName}; absence verified`);
      }
    } catch (error) {
      console.error(`[live] Cleanup failed for ${collectionName}`);
      throw safeError(error);
    } finally {
      globalThis.fetch = originalFetch;
      await client.close();
      await server.close();
    }
  }
});
