import type {
  FetchDocsInput,
  ListDocsInput,
  QueryCollectionInput
} from "@functional-systems/lambdadb";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

import {
  fieldsSchema,
  jsonResult,
  nameSchema,
  partitionFilterSchema,
  readRefSchema,
  withLambdaDB
} from "./shared.js";
import type { ToolContext } from "./shared.js";

const facetsSchema = z.record(z.string(), z.strictObject({
  size: z.number().int().min(1).max(100).nullable().optional()
    .describe("Maximum buckets; omitted or null uses the server default of 10.")
})).refine((facets) => Object.keys(facets).length <= 5, "At most five facet fields may be requested.")
  // Zod refinements are not represented in JSON Schema without explicit metadata.
  .meta({ maxProperties: 5 })
  .describe("Keyword field names (including dotted paths) mapped to bucket options. Requires newly built keyword indexes on a supporting server.");

// The SDK validates UTF-8 byte budgets, nonblank text, unique paths/criteria,
// scoring-query requirements and cross-field bounds before sending HTTP.
const rerankOptions = {
  queryText: z.string().min(1).describe("Required nonblank query text, at most 8 KiB UTF-8, including for raw vector queries."),
  fields: z.array(z.string().min(1)).min(1).max(8).meta({ uniqueItems: true })
    .describe("Unique stored scalar text paths in model input order; separate from returned fields projection."),
  candidateSize: z.number().int().min(1).max(1000).nullable().optional()
    .describe("Merged candidate cap, at least final size. Omitted/null defaults to max(50, size); never changes knn.k."),
  onFailure: z.enum(["error", "returnOriginal"]).nullable().optional()
    .describe("Omitted/null defaults to error. returnOriginal covers only eligible provider failures.")
};
// SDK 0.13.0 RerankConfig: TypesafeRerankConfig | CohereRerankConfig, discriminated by provider.
const rerankSchema = z.discriminatedUnion("provider", [
  z.strictObject({
    provider: z.literal("typesafe"),
    model: z.literal("jev-1.13.0"),
    ...rerankOptions,
    criteria: z.array(z.string().min(1)).min(2).max(10).meta({ uniqueItems: true }).nullable().optional()
      .describe("Distinct nonblank descriptions from lowest to highest relevance, at most 2 KiB each and 8 KiB total UTF-8. Omitted/null uses defaults.")
  }),
  z.strictObject({
    provider: z.literal("cohere"),
    model: z.enum(["rerank-v5.0-pro", "rerank-v5.0-fast"]),
    ...rerankOptions,
    criteria: z.null().optional().describe("Unsupported for Cohere; omit or send null.")
  })
]).nullable().optional().describe("Optional per-query native reranking with typesafe/jev-1.13.0 (optional criteria) or cohere/rerank-v5.0-pro|rerank-v5.0-fast (no criteria); requires a scoring query and positive size, forbids sort. LambdaDB supplies provider credentials; model availability depends on the server.");

const includeVectorsSchema = z.boolean().optional()
  .describe("Include stored vector values in returned documents; default false because vectors make responses large.");
const consistentReadSchema = z.boolean().optional()
  .describe("Include the branch's pending writes (bulk imports appear after indexing). Allowed with an omitted ref, a branch ref, or an alias that targets a branch; a tag ref or an alias that targets a tag rejects true.");
// ListDocsSortField of the public contract: lowercase directions only, unlike query sort.
const listSortSchema = z.array(
  z.record(z.string(), z.enum(["asc", "desc"]))
    .refine((field) => Object.keys(field).length === 1, "Each sort object names exactly one field.")
    // Zod refinements are not represented in JSON Schema without explicit metadata.
    .meta({ minProperties: 1, maxProperties: 1 })
).min(1).max(4).optional()
  .describe("1–4 single-field objects, each mapping a keyword, long, double or datetime field to 'asc' or 'desc', e.g. [{category: 'asc'}, {createdAt: 'desc'}]; ascending document ID breaks ties. Omit for ascending document ID order; an empty array is rejected.");

export function registerReadTools(server: McpServer, config: ToolContext): void {
  server.registerTool(
    "lambdadb_list_collections",
    {
      title: "List Collections",
      description: "List one page of collections in the configured project. Follow nextPageToken when more inventory is needed; a page is not the full list. For field types and indexes of a chosen collection, use lambdadb_get_collection.",
      annotations: {
        readOnlyHint: true,
        openWorldHint: false
      },
      inputSchema: z.strictObject({
        size: z.number().int().min(1).max(100).optional().describe("Collections per page (1–100)."),
        pageToken: z.string().optional().describe("Opaque nextPageToken from the previous response.")
      })
    },
    ({ size, pageToken }) => withLambdaDB(config, async (client, project) => {
      const result = await client.listCollections({ size, pageToken });
      return jsonResult(`Collections in project ${project.projectName}.`, result);
    })
  );

  server.registerTool(
    "lambdadb_get_collection",
    {
      title: "Get Collection",
      description: "Inspect a collection's field types and indexConfigs before constructing searches. indexConfigs and document counts describe branch main; another branch, a tag or an alias carries its own schema in lambdadb_get_branch, lambdadb_get_tag or lambdadb_get_alias. Use lambdadb_query_collection for documents, or lambdadb_list_docs with size 1 to see a sample document's actual field values.",
      annotations: {
        readOnlyHint: true,
        openWorldHint: false
      },
      inputSchema: z.strictObject({
        collectionName: nameSchema
      })
    },
    ({ collectionName }) => withLambdaDB(config, async client => {
      const result = await client.collection(collectionName).get();
      return jsonResult("Collection metadata loaded successfully.", result);
    })
  );

  server.registerTool(
    "lambdadb_query_collection",
    {
      title: "Query Collection",
      description:
        "Search documents with full-text, vector, boolean, or hybrid queries and return ranked results. Call lambdadb_get_collection first to learn field names and index types. Omit query for a small match-all sample; use lambdadb_fetch_docs for known IDs and lambdadb_list_docs to scan without ranking. Results wrap document fields under docs[].doc and are not all matches. Optional Bayesian hybrid search, native reranking and keyword facets require a supporting server; facets require newly built keyword indexes. size: 0 requires facets and forbids reranking. Reranking requires a scoring query and forbids sort; it does not enable vector/hybrid facets. Applied envelope score is an evaluation score, retrievalScore preserves search score, and rerank metadata reports status. With includeSubqueryScores, each docs[] item also has subqueryScores next to score.",
      annotations: {
        readOnlyHint: true,
        openWorldHint: false
      },
      inputSchema: z.strictObject({
        collectionName: nameSchema,
        size: z.number().int().min(0).max(1000).optional()
          .describe("Documents to return (1–1000), or 0 with nonempty facets. Keep exploration small (20 or fewer) and use fields to leave out large stored fields; every returned document is passed through in full."),
        // Preserve SDK/server validation and error classification for free-form queries.
        candidateSize: z.number().int().optional().describe(
          "Bayesian without rerank requires 1 <= size <= candidateSize <= 1000 (size defaults to 10 on the server). With rerank, omit this field and use rerank.candidateSize, whose default is unchanged. Unsupported for other queries; server validates these combinations."
        ),
        includeSubqueryScores: z.boolean().nullable().optional().describe(
          "Set true only with a top-level rrf, bayesian, mm or l2 query (HTTP 400 otherwise) to add subqueryScores to each docs[] item: every subquery's score before fusion, in request order. A null entry means the document is outside that subquery's candidates, not that it does not match; 0 is a computed score."
        ),
        query: z.record(z.string(), z.any()).optional().describe(
          "Query object; omit for match-all. Full-text: {queryString: {query: 'refund policy', defaultField: 'text'}} with Lucene syntax (field:value, AND/OR/NOT, \"phrase\", wildcard*, ranges [a TO b], *:* match-all). Vector: {knn: {field: 'embedding', queryText: '...' or queryVector: [...], k: 10, filter?: {queryString: ...}}}; native embedding fields use exactly one of queryText, ordered queryInputs [{type: 'text'|'image', value}] or queryVector (a direct vector skips inference), caller-provided vector fields use queryVector. Boolean: {bool: [{queryString: {...}, occur: 'filter'|'must'|'must_not'|'should', boost?}, ...]} with one query-type key per clause. Substring filter: {substring: {field, value, ignoreCase?}} matches documents whose text field (created with substringIndex: true; dotted path for nested fields) contains value literally, not analyzed and case-sensitive unless ignoreCase; it is accepted in any clause position, including bool, knn.filter and hybrid subqueries, and never scores. Top-level bayesian is an array of exactly two subqueries, with no explicit boosts on either subquery or its Boolean descendants. Nested rank fusion and fusion weights are unsupported. Server validates the query contract."
        ),
        facets: facetsSchema.optional(),
        rerank: rerankSchema,
        ref: readRefSchema.optional(),
        consistentRead: consistentReadSchema,
        includeVectors: includeVectorsSchema,
        // JSON Schema conversion drops RegExp flags; encode case folding in the pattern.
        sort: z.array(z.record(
          z.string(), z.string().regex(/^([aA][sS][cC]|[dD][eE][sS][cC])$/, "Sort direction must be 'asc' or 'desc'.")
        )).optional().describe("Ordered single-key objects mapping an indexed field to 'asc' or 'desc', e.g. [{createdAt: 'desc'}]. Omit for score order; not allowed with rerank."),
        fields: fieldsSchema.optional(),
        partitionFilter: partitionFilterSchema.optional()
      }).superRefine((input, context) => {
        if (input.size === 0 && Object.keys(input.facets ?? {}).length === 0) {
          context.addIssue({ code: "custom", path: ["facets"], message: "size: 0 requires at least one facet." });
        }
      }).meta({
        // Claude on Bedrock rejects top-level allOf/anyOf/oneOf. Preserve both
        // cross-field rules with conditionals; reranking already forbids size: 0.
        if: { properties: { rerank: { type: "object" } }, required: ["rerank"] },
        then: {
          required: ["query"],
          properties: { size: { minimum: 1 } },
          not: { required: ["sort"] }
        },
        else: {
          if: { properties: { size: { const: 0 } }, required: ["size"] },
          then: { required: ["facets"], properties: { facets: { minProperties: 1 } } }
        }
      })
    },
    ({
      collectionName,
      size,
      candidateSize,
      includeSubqueryScores,
      query,
      facets,
      rerank,
      ref,
      consistentRead,
      includeVectors,
      sort,
      fields,
      partitionFilter
    }) => withLambdaDB(config, async client => {
      // The SDK validates read options at request time.
      const input = {
        query,
        facets,
        rerank,
        size,
        candidateSize,
        includeSubqueryScores,
        ref,
        consistentRead,
        includeVectors,
        sort,
        fields,
        partitionFilter
      } as QueryCollectionInput;
      const result = await client.collection(collectionName).query(input);
      return jsonResult("Collection query completed successfully.", result);
    })
  );

  server.registerTool(
    "lambdadb_list_docs",
    {
      title: "List Documents",
      description: "List one page of documents at the selected ref in ascending document ID order, or by sort. A branch listing reads its published snapshot unless consistentRead is set; a tag, or an alias that targets a tag, also includes the tag's captured pending writes. A listing with a large pending payload can fail with HTTP 429; retry later. To continue, call again with pageToken set to nextPageToken and every other argument exactly as before: the token is bound to size, sort, consistentRead, filter, fields, partitionFilter, includeVectors and ref, and any change fails with HTTP 400. With a substring filter a page can hold fewer than size documents, or none, while nextPageToken is present: the list ends only when nextPageToken is absent. Use lambdadb_fetch_docs for known IDs or lambdadb_query_collection for indexed search.",
      annotations: {
        readOnlyHint: true,
        openWorldHint: false
      },
      inputSchema: z.strictObject({
        collectionName: nameSchema,
        size: z.number().int().min(1).max(1000).optional().describe("Documents per page (1–1000). Keep pages small and use fields to leave out large stored fields; every returned document is passed through in full."),
        pageToken: z.string().optional().describe("Opaque nextPageToken from the previous response. Repeat every other argument exactly as on the first page, leaving omitted ones omitted; a changed request condition fails with HTTP 400."),
        ref: readRefSchema.optional(),
        consistentRead: consistentReadSchema,
        sort: listSortSchema,
        filter: z.record(z.string(), z.any()).optional().describe("Filter applied before pagination using the queryString, substring and bool shapes of lambdadb_query_collection, e.g. {queryString: {query: 'category:docs'}} or {substring: {field: 'body', value: 'refund', ignoreCase: true}}. Vector and ranking queries are not allowed."),
        fields: fieldsSchema.optional(),
        includeVectors: includeVectorsSchema,
        partitionFilter: partitionFilterSchema.optional()
      })
    },
    ({
      collectionName, size, pageToken, ref, consistentRead, sort, filter, fields, includeVectors, partitionFilter
    }) => withLambdaDB(config, async client => {
      // The SDK validates read options at request time and sends consistentRead: false as if it
      // were omitted, so pages that send false and pages that omit it use the same HTTP method.
      const input = {
        size,
        pageToken,
        ref,
        consistentRead,
        sort,
        filter,
        fields,
        includeVectors,
        partitionFilter
      } as ListDocsInput;
      const result = await client.collection(collectionName).docs.list(input);
      // A substring filter can end a page early, so a short or empty page is not the end of the list.
      return jsonResult(result.nextPageToken === undefined
        ? "Documents listed successfully."
        : "Documents listed successfully. More documents may follow, even after a short or empty page: call again with pageToken set to nextPageToken.", result);
    })
  );

  server.registerTool(
    "lambdadb_fetch_docs",
    {
      title: "Fetch Documents",
      description: "Fetch known document IDs at the selected ref. Results wrap document fields under docs[].doc. A missing ID is not an error: check the ref and, for a recent write, use consistentRead on its branch or an alias that targets that branch.",
      annotations: {
        readOnlyHint: true,
        openWorldHint: false
      },
      inputSchema: z.strictObject({
        collectionName: nameSchema,
        ids: z.array(z.string().min(1)).min(1).max(1000).describe("Document id values to look up (1–1000). Use fields to leave out large stored fields; every returned document is passed through in full."),
        ref: readRefSchema.optional(),
        consistentRead: consistentReadSchema,
        includeVectors: includeVectorsSchema,
        fields: fieldsSchema.optional(),
        partitionFilter: partitionFilterSchema.optional()
      })
    },
    ({
      collectionName,
      ids,
      ref,
      consistentRead,
      includeVectors,
      fields,
      partitionFilter
    }) => withLambdaDB(config, async client => {
      // The SDK validates read options at request time.
      const input = {
        ids,
        ref,
        consistentRead,
        includeVectors,
        fields,
        partitionFilter
      } as FetchDocsInput;
      const result = await client.collection(collectionName).docs.fetch(input);
      return jsonResult("Documents fetched successfully.", result);
    })
  );
}
