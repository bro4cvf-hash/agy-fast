import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  fuzzyScorePath,
  rankFuzzyPaths,
  subsequenceCost,
} from "../src/utils/fuzzy-match.js";

describe("fuzzy-match", () => {
  it("scores exact basename and contiguous matches higher than scattered path matches", () => {
    const exactBase = fuzzyScorePath("routes", "src/api/routes.ts");
    const exactName = fuzzyScorePath("routes.ts", "src/api/routes.ts");
    const subdirMatch = fuzzyScorePath("routes", "src/routes/index.ts");
    const scattered = fuzzyScorePath("routes", "src/r_o_u_t_e_s/index.ts");

    assert.ok(exactBase > subdirMatch, `Expected ${exactBase} > ${subdirMatch}`);
    assert.ok(exactName > exactBase, `Expected ${exactName} > ${exactBase}`);
    assert.ok(subdirMatch > scattered, `Expected ${subdirMatch} > ${scattered}`);
    assert.equal(fuzzyScorePath("missing", "src/api/routes.ts"), -1);
    assert.equal(fuzzyScorePath("   ", "src/api/routes.ts"), -1);
    assert.equal(fuzzyScorePath("", "src/api/routes.ts"), -1);
  });

  it("supports multi-token queries, backslash normalization, and camel/path matching", () => {
    const multiA = fuzzyScorePath("SERV MCP", "mcpserv.ts");
    const multiB = fuzzyScorePath("SERV MCP", "mcp-server.ts");
    assert.ok(multiA > multiB, `Expected ${multiA} > ${multiB}`);
    assert.equal(fuzzyScorePath("SERV MISSING", "mcpserv.ts"), -1);

    const slashNorm = fuzzyScorePath("src\\tools\\batch", "src/tools/batch-search.ts");
    const posixQuery = fuzzyScorePath("src/tools/batch", "src/tools/batch-search.ts");
    assert.equal(slashNorm, posixQuery);
    assert.ok(slashNorm > 0);
  });

  it("handles Unicode and non-ASCII paths accurately", () => {
    const cjkExact = fuzzyScorePath("中文模块.ts", "src/中文模块.ts");
    const cjkSub = fuzzyScorePath("中文", "src/中文模块.ts");
    const cjkMiss = fuzzyScorePath("中文模块.js", "src/中文模块.ts");
    assert.ok(cjkExact > cjkSub);
    assert.equal(cjkMiss, -1);

    const accented = fuzzyScorePath("résumé", "docs/café/résumé.md");
    assert.ok(accented > 0);
    assert.equal(subsequenceCost("😀", "a😀b"), -59);
  });

  it("rankFuzzyPaths orders deterministically, enforces maxResults cap, and matches fuzzyScorePath", () => {
    const candidates = [
      "src/z/b_a_t_c_h.ts",
      "src/tools/batch-search.ts",
      "batch.ts",
      "src/batch-helper.ts",
      "src/unrelated.ts",
      "src/tools/中文batch.ts",
    ];

    const ranked = rankFuzzyPaths("batch", candidates, 2);
    assert.equal(ranked.totalMatched, 5);
    assert.equal(ranked.matches.length, 2);
    assert.equal(ranked.matches[0]!.path, "batch.ts");
    assert.equal(ranked.matches[1]!.path, "src/batch-helper.ts");

    for (const item of ranked.matches) {
      assert.equal(item.score, fuzzyScorePath("batch", item.path));
    }

    const emptyRank = rankFuzzyPaths("   ", candidates, 10);
    assert.deepEqual(emptyRank, { matches: [], totalMatched: 0 });

    const unicodeRank = rankFuzzyPaths("中文", candidates, 5);
    assert.equal(unicodeRank.totalMatched, 1);
    assert.equal(unicodeRank.matches[0]!.path, "src/tools/中文batch.ts");
  });
});
