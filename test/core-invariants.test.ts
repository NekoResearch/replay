import { afterAll, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  evaluateExpression,
  evaluatePredicate,
  evaluateTemporalFormula,
  parseExpression,
  temporalAlways,
  temporalEventually,
  temporalImplies,
  temporalNext,
  temporalPredicate,
  temporalWithin,
} from "../src/core/invariants/expression.ts";
import { sha256Hex } from "../src/core/invariants/hash.ts";
import {
  defaultInvariantProfile,
  hashInvariantProfile,
  isIgnoredRoute,
  mergeProfileLayers,
  parseInvariantProfile,
} from "../src/core/invariants/profile.ts";
import {
  buildBlackBoxModel,
  buildWhiteBoxModel,
  deriveInvariantCandidates,
  profileExtractors,
  type SourceClaim,
} from "../src/core/invariants/derivation.ts";
import { makeInvariant, makeProbe, type Invariant } from "../src/core/invariants/invariant.ts";
import {
  armVisibilityFor,
  filterInvariantsForArm,
  findingPolicyForInvariant,
  isProvenanceAdmissible,
  provenancePolicy,
} from "../src/core/invariants/policy.ts";
import { validateInvariants } from "../src/core/invariants/validation.ts";
import type { ProbeTask } from "../src/core/invariants/probe.ts";
import {
  buildCoverageMatrix,
  invariantCoverageGaps,
  planProbes,
  planProbesForProfile,
} from "../src/core/invariants/probe.ts";
import { linkCrossLensFindings } from "../src/core/invariants/links.ts";
import { directionPromptLines } from "../src/core/directions.ts";
import { buildVerificationPlan, planForArm } from "../src/verifier/planner.ts";
import { buildCrossLensLinks } from "../src/server/cross-lens-links.ts";
import { renderPlaywrightExport, renderPytestExport } from "../src/verifier/export.ts";
import {
  evaluateInvariant,
  evaluateInvariants,
  observationFromSymbols,
} from "../src/core/invariants/eval.ts";
import {
  renderBoundaryGuidance,
  renderInvariantTasks,
  renderOnlineEvaluationNotice,
  renderProbePlan,
  renderResponsivePromptLinesForViewports,
} from "../src/core/invariants/render.ts";
import {
  BUILTIN_TEMPLATES,
  legacyOracleTemplates,
  templateRegistry,
  templatesByPack,
} from "../src/core/invariants/templates.ts";
import {
  extractNetworkSymbols,
  pushResponseRecord,
  type NetworkResponseRecord,
} from "../src/server/observers.ts";
import {
  invariantProfilePath,
  readInvariantProfileFile,
  resolveInvariantProfile,
  writeInvariantProfileFile,
} from "../src/server/invariant-profile.ts";
import { parseOracle, evaluateOracle } from "../src/verifier/oracle.ts";
import { runReferee } from "../src/verifier/referee.ts";
import { extractSourceClaims } from "../src/server/spec-extractor.ts";
import { MockLanguageModelV4 } from "ai/test";
import { BrowserDriver, genericSnapshotSymbols } from "../src/server/browser.ts";
import { chromiumStatus } from "../src/server/chromium.ts";
import { runAgent } from "../src/server/agent.ts";
import { defaultInvariantProfile as defaultProfile } from "../src/core/invariants/profile.ts";
import { createHandler } from "../src/server/server.ts";
import { TargetStore } from "../src/server/targets.ts";
import { SessionStore } from "../src/server/store.ts";
import { StateGraph } from "../src/verifier/state-graph.ts";
import { modelWithStateGraph } from "../src/verifier/state-graph-model.ts";
import {
  applyReviewPolicy,
  applyRuntimeInvariants,
  buildPlanningInvariants,
  buildSessionInvariants,
  finalizeInvariants,
  profileStamp,
  writeInvariantArtifacts,
} from "../src/server/invariant-session.ts";
import type { SessionRecord } from "../src/server/types.ts";
import { createRegressionScenario } from "../src/verifier/regressions.ts";

const tempRoot = mkdtempSync(join(tmpdir(), "replay-core-invariants-"));

afterAll(() => {
  rmSync(tempRoot, { recursive: true, force: true });
});

function contractProfile() {
  return parseInvariantProfile({
    version: 1,
    id: "shop",
    revision: "r3",
    scope: { viewports: [{ label: "mobile", width: 390, height: 844 }] },
    domainPriors: {
      entities: [{ id: "cart", name: "Cart", fields: [{ name: "total", type: "money" }] }],
    },
    contracts: [
      {
        id: "cart-total-matches-items",
        capability: "domain.entity.cart",
        provenance: "user_contract",
        symbols: {
          cart: { from: "dom", selector: "[data-testid=cart]", type: "object" },
        },
        statement: "cart.total == sum(cart.rows, row => row.price * row.quantity)",
        oracle: { kind: "expression", compare: "numeric_equals", tolerance: 0.01 },
        probe: { navigate: "/cart", actions: [{ kind: "snapshot" }] },
      },
    ],
  });
}

function snapshotEvidence() {
  return {
    targetId: "demo",
    targetName: "Demo",
    targetDescription: "Login credentials: admin / admin.",
    targetUrl: "http://demo.test/",
    instruction: "Test forms, filters and mobile widths",
    hasShell: true,
    snapshot: {
      url: "http://demo.test/",
      title: "Books",
      elements: [
        { ref: "e1", role: "textbox", label: "Title", detail: "" },
        { ref: "e2", role: "button", label: "Save", detail: "" },
        { ref: "e3", role: "link", label: "Next page", detail: "" },
      ],
      text: "Books Title Save Next page filter",
      viewport: { width: 1440, height: 900 },
      layoutWarnings: [],
      symbols: { cart: { total: 26, rows: [{ price: 2, quantity: 3 }] } },
    },
  };
}

function deriveFor(profile = contractProfile()) {
  const hash = hashInvariantProfile(profile);
  const rawEvidence = snapshotEvidence();
  const evidence = {
    ...rawEvidence,
    targetId: rawEvidence.targetId,
    targetUrl: rawEvidence.targetUrl,
    instruction: rawEvidence.instruction,
    hasShell: rawEvidence.hasShell,
    snapshot: rawEvidence.snapshot,
  };
  const model = buildBlackBoxModel(evidence, profile, {
    id: profile.id,
    revision: profile.revision,
    hash,
  });
  const candidates = deriveInvariantCandidates({
    model,
    arm: "black-box",
    brief: "Users must be able to save a book. Invalid input should show an error.",
    instruction: evidence.instruction,
    profile,
    profileHash: hash,
  });
  const validated = validateInvariants(candidates, { model, arm: "black-box" });
  return { profile, hash, model, candidates, validated };
}

function manualInvariant(overrides: Partial<Invariant> = {}): Invariant {
  const invariant = makeInvariant({
    id: "contract.manual",
    title: "Manual contract",
    kind: "contract",
    scope: "global",
    statement: "value == 1",
    formula: parseExpression("value == 1"),
    temporal: null,
    appliesWhen: {},
    provenance: "user_contract",
    confidence: "confirmed",
    validationStatus: "planned",
    armVisibility: "both",
    probe: makeProbe({ strategy: "Observe value" }),
    oracle: { kind: "expression", tolerance: 0.01 },
    cost: { actions: 2, tokens: 200 },
    version: "1",
    templateId: "contract.manual",
    templatePack: "profile",
    profileId: "default",
    profileRevision: "1",
    profileHash: null,
    sourceRefs: [],
    symbols: ["value"],
    tags: [],
    ...overrides,
  });
  return invariant;
}

describe("expression parser and evaluator", () => {
  test("parses arithmetic, comparisons and lambda collection functions", () => {
    const expression = parseExpression(
      "sum(rows, r => r.price * r.quantity) == total && unique(rows, \"id\")",
    );
    const result = evaluatePredicate(expression, {
      symbols: {
        rows: [
          { price: 2, quantity: 3, id: "a" },
          { price: 4, quantity: 5, id: "b" },
        ],
        total: 26,
      },
    });
    expect(result.status).toBe("true");
    expect(evaluatePair("1 + 2 * 3 == 7")).toBe("true");
    expect(evaluatePair("10 / 2 - 3 == 2")).toBe("true");
    expect(evaluatePair("3 > 2 && 2 <= 2 && 1 != 2")).toBe("true");
    expect(evaluatePair("(1 + 2) * 3 == 9 && not(false) && !false")).toBe("true");
    const aggregate = evaluatePredicate(
      parseExpression(
        "all(rows, r => r.price > 0) && any(rows, r => r.price == 2) && " +
          "count(rows, r => r.price > 0) == 2 && 3 not in ids",
      ),
      { symbols: { rows: [{ price: 2 }, { price: 3 }], ids: [1, 2] } },
    );
    expect(aggregate.status).toBe("true");
    const lambdaKeys = evaluatePredicate(
      parseExpression(
        "unique(rows, r => r.id) && sorted(rows, r => r.n) && " +
          "sorted(rows, r => r.n, \"desc\") == false && contains(tags, \"a\")",
      ),
      { symbols: { rows: [{ id: "a", n: 1 }, { id: "b", n: 2 }], tags: ["a"] } },
    );
    expect(lambdaKeys.status).toBe("true");
    const duplicateKeys = evaluatePredicate(
      parseExpression("unique(rows, r => r.id)"),
      { symbols: { rows: [{ id: "a" }, { id: "a" }] } },
    );
    expect(duplicateKeys.status).toBe("false");
    const big = Array.from({ length: 800 }, (_, index) => index);
    expect(evaluatePredicate(parseExpression("x in many"), {
      symbols: { x: 799, many: big },
    }).status).toBe("unverifiable");
    expect(evaluatePredicate(parseExpression("x not in many"), {
      symbols: { x: 1, many: [1, 2] },
    }).status).toBe("false");
    const manyArgs = ["1", "1", "1", "1", "1", "1", "1", "1", "1", "1",
      "1", "1", "1", "1", "1", "1", "1"];
    const arity = evaluatePredicate(parseExpression(`abs(${manyArgs.join(",")}) == 1`), {
      symbols: {},
    });
    expect(arity.status).toBe("true");
  });

  test("uses numeric tolerance and supports bounded helper functions", () => {
    const tolerance = evaluatePredicate(parseExpression("value == 10.005"), {
      symbols: { value: 10 },
      tolerance: 0.01,
    });
    expect(tolerance.status).toBe("true");
    expect(() => parseExpression("subset([], values)")).toThrow();
    const simpler = evaluatePredicate(
      parseExpression(
        "within(round(1.234, 2), 1.23, 0.001) && contains(tags, \"a\") && " +
          "sorted(values, \"n\") && matches(\"abc\", \"^a\")",
      ),
      { symbols: { tags: ["a", "b"], values: [{ n: 1 }, { n: 2 }] } },
    );
    expect(simpler.status).toBe("true");
  });

  test("reports missing symbols as unverifiable and rejects malformed input", () => {
    expect(evaluatePredicate(parseExpression("missing == 1"), { symbols: {} }).status)
      .toBe("unverifiable");
    expect(evaluatePredicate(parseExpression("a == 1"), { symbols: { a: "x" } }).status)
      .toBe("false");
    for (const bad of ["", "1 +", "foo(", "a &&", "sum(1, )", "'unterminated"]) {
      expect(() => parseExpression(bad)).toThrow();
    }
  });

  test("evaluates bounded temporal operators over observed traces", () => {
    const trace = [
      observationFromSymbols({ ok: true }),
      observationFromSymbols({ ok: false }),
      observationFromSymbols({ ok: true }),
    ];
    const ok = temporalPredicate(parseExpression("ok == true"));
    expect(evaluateTemporalFormula(temporalAlways(ok), trace).status).toBe("false");
    expect(evaluateTemporalFormula(temporalEventually(ok), trace).status).toBe("true");
    expect(evaluateTemporalFormula(temporalNext(ok), trace).status).toBe("false");
    expect(evaluateTemporalFormula(temporalWithin(2, ok), trace).status).toBe("true");
    expect(evaluateTemporalFormula(temporalImplies(ok, ok), trace).status).toBe("true");
    expect(evaluateTemporalFormula(temporalAlways(ok), []).status).toBe("unverifiable");
    const missing = [observationFromSymbols({})];
    expect(evaluateTemporalFormula(temporalAlways(ok), missing).status).toBe("unverifiable");
    expect(evaluateTemporalFormula(temporalEventually(ok), missing).status).toBe("unverifiable");
    expect(evaluateTemporalFormula(temporalWithin(3, ok), trace).status).toBe("true");
    const earlyTrue = [
      observationFromSymbols({ ok: false }),
      observationFromSymbols({ ok: true }),
    ];
    expect(evaluateTemporalFormula(temporalWithin(3, ok), earlyTrue).status).toBe("true");
    const incomplete = [
      observationFromSymbols({ ok: false }),
      observationFromSymbols({ ok: false }),
      observationFromSymbols({ ok: false }),
      observationFromSymbols({ ok: false }),
    ];
    expect(evaluateTemporalFormula(temporalWithin(3, ok), incomplete).status).toBe("false");
    const incompleteWindow = [
      observationFromSymbols({ ok: false }),
      observationFromSymbols({ ok: false }),
    ];
    expect(evaluateTemporalFormula(temporalWithin(3, ok), incompleteWindow).status)
      .toBe("unverifiable");
    expect(evaluateTemporalFormula(temporalWithin(3, ok), missing).status).toBe("unverifiable");
    expect(evaluateTemporalFormula(temporalEventually(ok), [
      observationFromSymbols({}),
      observationFromSymbols({}),
    ]).status).toBe("unverifiable");
    expect(evaluateTemporalFormula(temporalEventually(ok), [
      observationFromSymbols({ ok: false }),
    ]).status).toBe("unverifiable");
    expect(evaluateTemporalFormula(temporalEventually(ok), [
      observationFromSymbols({ ok: false }),
      observationFromSymbols({ ok: true }),
    ]).status).toBe("true");
    const collated = temporalAlways(temporalPredicate(parseExpression('name == "alpha"')));
    expect(evaluateTemporalFormula(collated, [
      { symbols: { name: "ALPHA" }, collation: "case-insensitive" },
    ]).status).toBe("true");
  });
});

function evaluatePair(source: string): string {
  const values: Record<string, unknown> = {
    rows: [{ price: 2, quantity: 3, id: "a" }],
    total: 6,
    tags: ["a"],
    values: [{ n: 1 }],
  };
  const result = evaluatePredicate(parseExpression(source), {
    symbols: values as never,
  });
  return result.status;
}

describe("profile schema, hash, layering and files", () => {
  test("hashes canonical profiles with sha256 and layers layers in order", () => {
    expect(sha256Hex("abc")).toBe(
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    );
    const first = parseInvariantProfile({
      version: 1,
      revision: "a",
      scope: { entryPoints: ["/home"] },
      contracts: [{ id: "first", statement: "value == 1" }],
    });
    const second = { revision: "b", roles: [{ id: "admin" }] };
    const merged = mergeProfileLayers([{
      version: 1,
      revision: "a",
      scope: { entryPoints: ["/home"] },
      contracts: [{ id: "first", statement: "value == 1" }],
    }, second]);
    expect(merged.revision).toBe("b");
    expect(merged.scope.entryPoints).toEqual(["/home"]);
    expect(merged.contracts.length).toBe(1);
    expect(merged.roles.length).toBe(1);
    const equivalent = parseInvariantProfile({
      version: 1,
      revision: "a",
      scope: { entryPoints: ["/home"] },
      contracts: [{ id: "first", statement: "value == 1" }],
    });
    expect(hashInvariantProfile(first)).toBe(hashInvariantProfile(equivalent));
    expect(hashInvariantProfile(first).length).toBe(64);
  });

  test("rejects secrets, unknown keys, invalid contracts and invalid temporal bounds", () => {
    expect(() => parseInvariantProfile({ version: 1, secretToken: "x" })).toThrow();
    expect(() => parseInvariantProfile({ version: 1, password: "x" })).toThrow();
    expect(() => parseInvariantProfile({
      version: 1,
      contracts: [{ id: "bad", statement: "1 +" }],
    })).toThrow(/statement/);
    expect(() => parseInvariantProfile({
      version: 1,
      contracts: [{ id: "bad-temporal", statement: "a == 1", temporal: "within" }],
    })).toThrow(/withinSteps/);
    expect(() => parseInvariantProfile({
      version: 1,
      contracts: [{ id: "bad-extractor", symbols: { x: { from: "dom" } }, statement: "x == 1" }],
    })).toThrow(/selector/);
    expect(() => parseInvariantProfile({
      version: 1,
      contracts: [{
        id: "bad-selector",
        symbols: { x: { from: "dom", selector: "[", type: "string" } },
        statement: "x == 1",
      }],
    })).toThrow(/selector/);
    expect(() => parseInvariantProfile({
      version: 1,
      extractors: { x: { from: "dom", selector: "div[]", type: "string" } },
    })).toThrow(/selector/);
    for (const bad of ["div[foo==1]", "div[data-x=bar baz]"]) {
      expect(() => parseInvariantProfile({
        version: 1,
        extractors: { x: { from: "dom", selector: bad, type: "string" } },
      })).toThrow(/selector/);
    }
    for (const good of [
      'a[href="#"]', 'a[href^="#"]', '[data-x="1#2"]', 'div[data-x=""]', "div[data-x='']",
      'input[type="text" i]', "input[type=text i]",
    ]) {
      const profile = parseInvariantProfile({
        version: 1,
        extractors: { x: { from: "dom", selector: good, type: "string" } },
      });
      expect(profile.extractors["x"]?.selector).toBe(good);
    }
    expect(defaultInvariantProfile().id).toBe("default");
  });

  test("supports applies_when aliases and enforces extractor and symbol limits", () => {
    const profile = parseInvariantProfile({
      version: 1,
      domainPriors: { entities: [{ id: "cart", name: "Cart" }] },
      contracts: [{
        id: "alias-contract",
        applies_when: { capability: "domain.entity.cart", symbols: ["cart.total"] },
        statement: "cart.total >= 0",
        symbols: { "cart.total": { from: "literal", value: 1, type: "number" } },
      }],
    });
    expect(profile.contracts[0]?.applies_when?.capability).toBe("domain.entity.cart");
    const tooManySymbols = Object.fromEntries(
      Array.from({ length: 65 }, (_, index) => [
        `field${index}`,
        { from: "literal", value: index, type: "number" },
      ]),
    );
    expect(() => parseInvariantProfile({
      version: 1,
      contracts: [{ id: "too-many-symbols", symbols: tooManySymbols, statement: "x == 1" }],
    })).toThrow(/symbols/);
    const tooManyExtractors = Object.fromEntries(Array.from({ length: 129 }, (_, index) => [
      `extractor-${index}`,
      { from: "literal", value: index, type: "number" },
    ]));
    expect(() => parseInvariantProfile({ version: 1, extractors: tooManyExtractors }))
      .toThrow(/extractors/);
  });

  test("validates template packs, secret values, identifier maps and oracle contracts", () => {
    expect(() => parseInvariantProfile({
      version: 1,
      templatePacks: [
        { id: "same", templates: [] },
        { id: "same", templates: [] },
      ],
    })).toThrow(/duplicate template pack id/);
    expect(() => parseInvariantProfile({
      version: 1,
      templatePacks: [{
        id: "field",
        templates: [{
          id: "field.custom",
          kind: "field",
          scope: "field",
          title: "Custom field",
          statement: "Custom field check.",
          formula: "x == 1",
        }],
      }],
    })).toThrow(/collides with a built-in/);
    const tooManyPacks = Array.from({ length: 7 }, (_, index) => ({
      id: `pack_${index}`,
      templates: [],
    }));
    expect(() => parseInvariantProfile({ version: 1, templatePacks: tooManyPacks }))
      .toThrow(/custom template packs/);
    const allowed = parseInvariantProfile({
      version: 1,
      extractors: { "auth.token": { from: "literal", value: "expected", type: "string" } },
      contracts: [{
        id: "detector-contract",
        statement: "Any page error is a defect.",
        oracle: { kind: "detector", detector: "page_error", compare: "boolean_true" },
      }],
    });
    expect(allowed.extractors["auth.token"]).toBeDefined();
    expect(allowed.contracts[0]?.oracle.kind).toBe("detector");
    expect(() => parseInvariantProfile({
      version: 1,
      contracts: [{
        id: "embedded",
        symbols: { token: { from: "literal", value: "sk_live_1234567890abcdef", type: "string" } },
        statement: "token == true",
      }],
    })).toThrow(/secret/);
    expect(() => parseInvariantProfile({
      version: 1,
      extractors: { x: { from: "literal", value: "password123", type: "string" } },
      contracts: [{ id: "leak", statement: 'x == "password123"' }],
    })).toThrow(/secret/);
    expect(() => parseInvariantProfile({
      version: 1,
      contracts: [{
        id: "probe-secret",
        statement: "x == 1",
        probe: { actions: [{ kind: "type", value: "password123" }] },
      }],
    })).toThrow(/secret/);
    const ordinaryLiteral = parseInvariantProfile({
      version: 1,
      extractors: { x: { from: "literal", value: "user01", type: "string" } },
      contracts: [{
        id: "plain",
        statement: 'x == "secretary"',
        probe: { actions: [{ kind: "type", value: "Welcome1234567890" }] },
      }],
    });
    expect(ordinaryLiteral.extractors["x"]?.value).toBe("user01");
    const uiWords = parseInvariantProfile({
      version: 1,
      extractors: { label: { from: "literal", value: "Password", type: "string" } },
      contracts: [
        { id: "label-copy", statement: 'label == "Password"' },
        { id: "secret-copy", statement: 'label == "secret"' },
      ],
    });
    expect(uiWords.contracts).toHaveLength(2);
    expect(() => parseInvariantProfile({
      version: 1,
      extractors: { x: { from: "literal", value: "hunter2", type: "string" } },
    })).toThrow(/secret/);
    expect(() => parseInvariantProfile({
      version: 1,
      contracts: [{ id: "weak", statement: 'x == "hunter2"' }],
    })).toThrow(/secret/);
    expect(() => parseInvariantProfile({
      version: 1,
      contracts: [{
        id: "bad-temporal-oracle",
        statement: "Any runtime issue.",
        temporal: "always",
        oracle: { kind: "detector", detector: "any" },
      }],
    })).toThrow(/temporal operator requires expression oracle/);
    const withRoles = parseInvariantProfile({
      version: 1,
      roles: [{
        id: "admin",
        usernameEnv: "ADMIN_USERNAME",
        passwordEnv: "ADMIN_PASSWORD",
        expectedCapabilities: ["role.manage"],
      }],
    });
    expect(withRoles.roles[0]?.passwordEnv).toBe("ADMIN_PASSWORD");
  });

  test("reads, writes and layers invariant profile files with session override", () => {
    const root = join(tempRoot, "profile-project");
    mkdirSync(join(root, ".replay", "target"), { recursive: true });
    expect(readInvariantProfileFile(root)).toBeNull();
    const binding = resolveInvariantProfile(root, null);
    expect(binding.source).toBe("default");
    expect(binding.hash.length).toBe(64);
    writeInvariantProfileFile(root, {
      version: 1,
      id: "shop",
      revision: "r1",
      scope: { entryPoints: ["/shop"] },
    });
    expect(existsSync(invariantProfilePath(root))).toBe(true);
    const file = readInvariantProfileFile(root);
    expect(file?.id).toBe("shop");
    const overridden = resolveInvariantProfile(root, {
      version: 1,
      revision: "r2",
      scope: { entryPoints: ["/override"] },
    });
    expect(overridden.source).toBe("layered");
    expect(overridden.revision).toBe("r2");
    expect(overridden.config.scope.entryPoints).toEqual(["/override"]);
    expect(overridden.config.id).toBe("shop");
    expect(readFileSync(invariantProfilePath(root), "utf8")).toContain("\"shop\"");
  });
});

describe("software model and invariant derivation", () => {
  test("builds a black-box model from capabilities, form fields and profile domain", () => {
    const profile = contractProfile();
    const hash = hashInvariantProfile(profile);
    const model = buildBlackBoxModel(snapshotEvidence(), profile, {
      id: profile.id,
      revision: profile.revision,
      hash,
    });
    const capabilityIds = model.capabilities.map((capability) => capability.id);
    expect(capabilityIds).toContain("runtime");
    expect(capabilityIds).toContain("form");
    expect(capabilityIds).toContain("query");
    expect(capabilityIds).toContain("responsive");
    expect(capabilityIds).toContain("operation.create");
    expect(capabilityIds).toContain("role.admin");
    expect(model.entities.some((entity) => entity.id === "entity.cart")).toBe(true);
    expect(model.symbols[0]?.name).toBe("cart");
    expect(model.views[0]?.responsive).toBe(true);
    expect(model.missingCapabilities).toEqual([]);
  });

  test("bounds capabilities for large valid domain profiles without crashing", () => {
    const entities = Array.from({ length: 30 }, (_, entityIndex) => ({
      id: `entity${entityIndex}`,
      name: `Entity ${entityIndex}`,
      fields: Array.from({ length: 10 }, (_, fieldIndex) => ({
        name: `field${fieldIndex}`,
        type: "string" as const,
      })),
    }));
    const profile = parseInvariantProfile({
      version: 1,
      domainPriors: { entities },
    });
    const model = buildBlackBoxModel(snapshotEvidence(), profile, null);
    expect(model.capabilities.length).toBeLessThanOrEqual(256);
    expect(model.entities.length).toBeGreaterThanOrEqual(30);
  });

  test("derives validated invariants with provenance and custom contracts", () => {
    const result = deriveFor();
    const ids = result.validated.accepted.map((invariant) => invariant.id);
    expect(ids).toContain("contract.cart-total-matches-items");
    expect(ids.some((id) => id.startsWith("brief.requirement."))).toBe(true);
    expect(ids).toContain("operation.create_appears.created-record");
    expect(result.candidates.every((invariant) =>
      invariant.profileHash === result.hash
    )).toBe(true);
    expect(result.validated.accepted.every((invariant) =>
      invariant.validationStatus === "planned" || invariant.validationStatus === "held"
    )).toBe(true);
    expect(templatesByPack("implicit_runtime").length).toBeGreaterThan(4);
    expect(templateRegistry().get("collection.count_equals_rows")?.kind).toBe("collection");
    expect(result.validated.accepted.some((invariant) => invariant.temporal !== null)).toBe(true);
    expect(result.validated.accepted.some((invariant) => invariant.formula !== null)).toBe(true);
    expect(result.validated.accepted.filter((invariant) =>
      invariant.provenance !== "brief"
    ).every((invariant) => invariant.oracle.kind !== "legacy")).toBe(true);
    expect(BUILTIN_TEMPLATES.every((template) => template.oracleKind !== "legacy")).toBe(true);
    const acceptedTemplates = new Set(result.validated.accepted.map((item) => item.templateId));
    for (const templateId of [
      "implicit_runtime.unexpected_4xx",
      "temporal.always",
      "temporal.eventually",
      "temporal.next",
      "temporal.within",
      "temporal.implies",
      "temporal.loading_resolves",
      "temporal.error_clears_or_actionable",
      "temporal.validation_preserves_input",
    ]) {
      expect(acceptedTemplates.has(templateId)).toBe(true);
    }
    expect(result.model.states.every((state) => state.selfCheck !== null)).toBe(true);
    expect(result.model.transitions.some((transition) =>
      transition.preconditions.length > 0 && transition.postconditions.length > 0
    )).toBe(true);
    expect(legacyOracleTemplates()).toContain("load_clean");
  });

  test("instantiates custom declarative template packs from a profile", () => {
    const profile = parseInvariantProfile({
      version: 1,
      id: "pack-project",
      revision: "r1",
      domainPriors: {
        entities: [{ id: "cart", name: "Cart", fields: [{ name: "total", type: "money" }] }],
      },
      templatePacks: [{
        id: "shop_pack",
        version: "2",
        priority: 5,
        confirmationPolicy: "strict",
        templates: [{
          id: "shop_pack.cart_total",
          kind: "contract",
          scope: "query",
          title: "Cart total",
          statement: "Cart total equals the line items.",
          legacyOracleTemplate: "custom_observed",
          oracleKind: "expression",
          requiredCapabilities: ["domain.entity.cart"],
          formula: "cart.total == sum(cart.rows, r => r.price * r.quantity)",
        }],
      }],
    });
    const model = buildBlackBoxModel(snapshotEvidence(), profile, null);
    const candidates = deriveInvariantCandidates({
      model,
      arm: "black-box",
      brief: "",
      instruction: "Check the cart",
      profile,
      profileHash: hashInvariantProfile(profile),
    });
    const custom = candidates.find((invariant) => invariant.templatePack === "shop_pack");
    expect(custom).toBeDefined();
    expect(custom?.formula?.kind).toBe("binary");
    expect(custom?.oracle.kind).toBe("expression");
    expect(candidates.some((invariant) => invariant.templatePack === "implicit_runtime"))
      .toBe(true);
    expect(candidates.some((invariant) => invariant.templatePack === "field")).toBe(true);
    expect(custom?.tags).toContain("priority:5");
    expect(custom?.tags).toContain("confirmation:strict");
    expect(findingPolicyForInvariant(custom as Invariant, "black-box").requiresFreshConfirmation)
      .toBe(true);
    expect(() => parseInvariantProfile({
      version: 1,
      templatePacks: [{
        id: "bad_pack",
        templates: [{
          id: "wrong_prefix.total",
          kind: "contract",
          scope: "global",
          title: "Bad",
          statement: "Bad template.",
        }],
      }],
    })).toThrow(/pack id/);
  });

  test("honors custom template oracle kinds and keeps distinct profile contracts", () => {
    const profile = parseInvariantProfile({
      version: 1,
      id: "pack-oracles",
      contracts: [
        {
          id: "a",
          statement: "x == 1",
          symbols: { x: { from: "literal", value: 1, type: "number" } },
        },
        {
          id: "b",
          statement: "x == 1",
          symbols: { x: { from: "literal", value: 1, type: "number" } },
        },
        {
          id: "ev",
          statement: "ok == true",
          temporal: "eventually",
          symbols: { ok: { from: "literal", value: false, type: "boolean" } },
        },
      ],
      templatePacks: [{
        id: "oracle_pack",
        templates: [
          {
            id: "oracle_pack.temporal",
            kind: "temporal",
            scope: "global",
            title: "Temporal custom",
            statement: "Eventually ok.",
            oracleKind: "temporal",
            temporal: "eventually",
            formula: "ok == true",
          },
          {
            id: "oracle_pack.detector",
            kind: "universal_runtime",
            scope: "global",
            title: "Detector custom",
            statement: "No page errors.",
            oracleKind: "detector",
            formula: "ok == true",
          },
          {
            id: "oracle_pack.layout",
            kind: "visual_layout",
            scope: "viewport",
            title: "Layout custom",
            statement: "No overlap.",
            oracleKind: "layout_issue",
            formula: "ok == true",
          },
        ],
      }],
    });
    const model = buildBlackBoxModel(snapshotEvidence(), profile, null);
    const candidates = deriveInvariantCandidates({
      model,
      arm: "black-box",
      brief: "",
      instruction: "",
      profile,
      profileHash: hashInvariantProfile(profile),
    });
    const contractIds = candidates
      .filter((item) => item.templateId === "profile.contract")
      .map((item) => item.id);
    expect(contractIds).toContain("contract.a");
    expect(contractIds).toContain("contract.b");
    expect(contractIds).toContain("contract.ev");
    expect(contractIds).not.toContain("temporal.eventually.ev");
    expect(candidates.filter((item) => item.id === "contract.ev").length).toBe(1);
    const temporal = candidates.find((item) => item.templateId === "oracle_pack.temporal");
    const detector = candidates.find((item) => item.templateId === "oracle_pack.detector");
    const layout = candidates.find((item) => item.templateId === "oracle_pack.layout");
    expect(temporal?.oracle.kind).toBe("temporal");
    expect(temporal?.temporal?.kind).toBe("eventually");
    expect(temporal?.formula).toBeNull();
    expect(detector?.oracle.kind).toBe("detector");
    expect(detector?.formula).toBeNull();
    expect(layout?.oracle.kind).toBe("layout_issue");
    expect(layout?.formula).toBeNull();
  });

  test("keeps stable contract ids distinct for long and punctuated ids", () => {
    const profile = parseInvariantProfile({
      version: 1,
      contracts: [
        { id: "checkout-cart-total-matches-items", statement: "a == 1" },
        { id: "checkout-cart-total-matches-taxes", statement: "b == 2" },
        { id: "cart.total", statement: "c == 3" },
        { id: "cart-total", statement: "d == 4" },
      ],
    });
    const model = buildBlackBoxModel(snapshotEvidence(), profile, null);
    const candidates = deriveInvariantCandidates({
      model,
      arm: "black-box",
      brief: "",
      instruction: "",
      profile,
      profileHash: hashInvariantProfile(profile),
    }).filter((item) => item.templateId === "profile.contract");
    expect(candidates).toHaveLength(4);
    expect(new Set(candidates.map((item) => item.id)).size).toBe(4);
    expect(candidates.map((item) => item.statement).sort()).toEqual([
      "a == 1", "b == 2", "c == 3", "d == 4",
    ]);
    const generatedForm = deriveInvariantCandidates({
      model,
      arm: "black-box",
      brief: "",
      instruction: "",
      profile: parseInvariantProfile({
        version: 1,
        contracts: [
          { id: "cart_total", statement: "a == 1" },
          { id: "cart-total-e8130f40", statement: "b == 2" },
        ],
      }),
      profileHash: null,
    }).filter((item) => item.templateId === "profile.contract");
    expect(generatedForm).toHaveLength(2);
    expect(new Set(generatedForm.map((item) => item.id)).size).toBe(2);
  });

  test("keeps long field template ids distinct across entity names", () => {
    const entities = [
      {
        id: "alpha",
        name: "Customer Account Configuration",
        fields: [{ name: "value", required: true }],
      },
      {
        id: "beta",
        name: "Customer Account Configurator",
        fields: [{ name: "value", required: true }],
      },
      {
        id: "gamma",
        name: "Customer Account Configuration Extended",
        fields: [{ name: "value", required: true }],
      },
    ];
    const profile = parseInvariantProfile({ version: 1, domainPriors: { entities } });
    const model = buildBlackBoxModel(snapshotEvidence(), profile, null);
    const fieldCandidates = deriveInvariantCandidates({
      model,
      arm: "black-box",
      brief: "",
      instruction: "",
      profile,
      profileHash: hashInvariantProfile(profile),
    }).filter((item) => item.templatePack === "field" &&
      (item.templateId === "field.equality" || item.templateId === "field.required") &&
      item.statement.includes("Customer Account"));
    expect(fieldCandidates).toHaveLength(6);
    expect(new Set(fieldCandidates.map((item) => item.id)).size).toBe(6);
    const prefix = "Customer Account Configuration ".repeat(4).slice(0, 140);
    const longEntities = ["A", "B", "C"].map((suffix, index) => ({
      id: `entity-${index}`,
      name: `${prefix}${suffix}`,
      fields: [{ name: "value", required: true }],
    }));
    const longProfile = parseInvariantProfile({
      version: 1,
      domainPriors: { entities: longEntities },
    });
    const longModel = buildBlackBoxModel(snapshotEvidence(), longProfile, null);
    const longSubjectCandidates = deriveInvariantCandidates({
      model: longModel,
      arm: "black-box",
      brief: "",
      instruction: "",
      profile: longProfile,
      profileHash: hashInvariantProfile(longProfile),
    }).filter((item) => item.templatePack === "field" &&
      (item.templateId === "field.equality" || item.templateId === "field.required") &&
      longEntities.some((entity) =>
        item.tags.includes(
          `subject:${sha256Hex(`${entity.name} value`).slice(0, 16)}`,
        )
      ));
    expect(longSubjectCandidates).toHaveLength(6);
    expect(new Set(longSubjectCandidates.map((item) => item.id)).size).toBe(6);
  });

  test("evaluates temporal implications on loading-only and loading-with-content pages", () => {
    const result = deriveFor();
    const implication = result.candidates.find((item) => item.templateId === "temporal.implies");
    expect(implication).toBeDefined();
    if (implication === undefined) return;
    const loadingOnly = observationFromSymbols(genericSnapshotSymbols({
      elements: [{ ref: "e1", role: "progressbar", label: "Loading", detail: "" }],
      text: "Loading",
    }));
    const loadingWithContent = observationFromSymbols(genericSnapshotSymbols({
      elements: [
        { ref: "e1", role: "progressbar", label: "Loading", detail: "" },
        { ref: "e2", role: "button", label: "Save", detail: "" },
      ],
      text: "Dashboard",
    }));
    expect(evaluateInvariant(implication, { observations: [loadingOnly] }).status)
      .toBe("falsified");
    expect(evaluateInvariant(implication, { observations: [loadingWithContent] }).status)
      .toBe("held");
  });

  test("maps unexpected_4xx runtime template to the 4xx detector", () => {
    const result = deriveFor();
    const invariant = result.candidates.find((item) =>
      item.id === "implicit_runtime.unexpected_4xx"
    );
    expect(invariant?.oracle.kind).toBe("detector");
    if (invariant?.oracle.kind === "detector") {
      expect(invariant.oracle.detector).toBe("http_4xx");
    }
  });

  test("applies profile priority and confirmation to built-in template packs", () => {
    const profile = parseInvariantProfile({
      version: 1,
      domainPriors: {
        entities: [{
          id: "item",
          name: "Item",
          fields: [{ name: "total", type: "money", bounds: { min: 0, max: 10 } }],
        }],
      },
      templatePacks: [{
        id: "field",
        priority: 5,
        confirmationPolicy: "strict",
        templates: [],
      }],
    });
    const model = buildBlackBoxModel(snapshotEvidence(), profile, null);
    const candidates = deriveInvariantCandidates({
      model,
      arm: "black-box",
      brief: "",
      instruction: "",
      profile,
      profileHash: hashInvariantProfile(profile),
    });
    const fieldInvariant = candidates.find((item) => item.templatePack === "field");
    expect(fieldInvariant?.tags).toContain("priority:5");
    expect(fieldInvariant?.tags).toContain("confirmation:strict");
  });

  test("instantiates field metadata templates and profile field hints", () => {
    const profile = parseInvariantProfile({
      version: 1,
      domainPriors: {
        entities: [{
          id: "item",
          name: "Item",
          fields: [
            { name: "total", type: "money", bounds: { min: 0, max: 100 } },
            { name: "code", type: "string", defaultValue: "none" },
            { name: "count", type: "integer", monotonic: true },
            { name: "status", type: "enum" },
          ],
        }],
      },
    });
    const model = buildBlackBoxModel(snapshotEvidence(), profile, null);
    const candidates = deriveInvariantCandidates({
      model,
      arm: "black-box",
      brief: "",
      instruction: "Inspect fields",
      profile,
      profileHash: hashInvariantProfile(profile),
    });
    const templateIds = new Set(candidates.map((item) => item.templateId));
    for (const templateId of [
      "field.range",
      "field.default",
      "field.monotonicity",
      "field.finite_set",
      "field.domain",
    ]) {
      expect(templateIds.has(templateId)).toBe(true);
    }
    const defaultField = model.entities.find((entity) => entity.id === "entity.item")
      ?.fields.find((field) => field.name === "code");
    expect(defaultField?.defaultValue).toBe("none");
  });

  test("honors profile contract oracle kinds, comparison and implies temporal", () => {
    const profile = parseInvariantProfile({
      version: 1,
      contracts: [
        {
          id: "detect",
          statement: "Page error is a defect.",
          oracle: { kind: "detector", detector: "page_error" },
        },
        {
          id: "layout",
          statement: "No overlap is a defect.",
          oracle: { kind: "layout_issue", warning: "overlap" },
        },
        {
          id: "legacy",
          statement: "Legacy contract.",
          oracle: { kind: "legacy", legacyKind: "load_clean" },
        },
        {
          id: "false-check",
          statement: "ok == true",
          oracle: { kind: "expression", compare: "boolean_false" },
        },
        {
          id: "impl-check",
          statement: "loading implies ready",
          temporal: "implies",
          oracle: { kind: "expression", compare: "boolean_true" },
        },
      ],
    });
    const model = buildBlackBoxModel(snapshotEvidence(), profile, null);
    const candidates = deriveInvariantCandidates({
      model,
      arm: "black-box",
      brief: "",
      instruction: "",
      profile,
      profileHash: hashInvariantProfile(profile),
    });
    const byId = new Map(candidates
      .filter((item) => item.templateId === "profile.contract")
      .map((item) => [item.id, item]));
    const detect = byId.get("contract.detect");
    const layout = byId.get("contract.layout");
    const legacy = byId.get("contract.legacy");
    const falseCheck = byId.get("contract.false-check");
    const impl = byId.get("contract.impl-check");
    expect(detect?.oracle.kind).toBe("detector");
    expect(layout?.oracle.kind).toBe("layout_issue");
    expect(legacy?.oracle.kind).toBe("legacy");
    expect(falseCheck?.formula?.kind).toBe("unary");
    expect(impl?.temporal?.kind).toBe("implies");
    expect(detect).toBeDefined();
    expect(layout).toBeDefined();
    expect(legacy).toBeDefined();
    expect(falseCheck).toBeDefined();
    expect(impl).toBeDefined();
    if (detect === undefined || layout === undefined || legacy === undefined ||
      falseCheck === undefined || impl === undefined) return;
    expect(evaluateInvariant(detect, {
      observations: [observationFromSymbols({}, { detectorKinds: ["page_error"] })],
    }).status).toBe("falsified");
    expect(evaluateInvariant(layout, {
      observations: [observationFromSymbols({}, { layoutWarnings: ["overlap"] })],
    }).status).toBe("falsified");
    expect(evaluateInvariant(legacy, {
      observations: [observationFromSymbols({})],
    }).status).toBe("unverifiable");
    expect(evaluateInvariant(falseCheck, {
      observations: [observationFromSymbols({ ok: true })],
    }).status).toBe("falsified");
    expect(evaluateInvariant(falseCheck, {
      observations: [observationFromSymbols({ ok: false })],
    }).status).toBe("held");
    expect(evaluateInvariant(impl, {
      observations: [observationFromSymbols({ loading: true, ready: false })],
    }).status).toBe("falsified");
    expect(evaluateInvariant(impl, {
      observations: [observationFromSymbols({ loading: false, ready: false })],
    }).status).toBe("held");
  });

  test("applies profile collation to derived contract invariants", () => {
    const profile = parseInvariantProfile({
      version: 1,
      tolerances: { collation: "case-insensitive" },
      contracts: [{
        id: "name-case",
        statement: 'name == "alpha"',
        symbols: { name: { from: "dom", selector: "#name", type: "string" } },
      }],
    });
    const model = buildBlackBoxModel(snapshotEvidence(), profile, null);
    const candidates = deriveInvariantCandidates({
      model,
      arm: "black-box",
      brief: "",
      instruction: "",
      profile,
      profileHash: hashInvariantProfile(profile),
    });
    const contract = candidates.find((item) => item.id === "contract.name-case");
    expect(contract?.tags).toContain("collation:case-insensitive");
    expect(contract).toBeDefined();
    if (contract === undefined) return;
    expect(evaluateInvariant(contract, {
      observations: [observationFromSymbols({ name: "ALPHA" })],
    }).status).toBe("held");
  });

  test("honors maxInvariants and ignored routes from the profile", () => {
    const profile = parseInvariantProfile({
      version: 1,
      scope: { entryPoints: ["/", "/admin"], ignoredRoutes: ["/admin"] },
      explorationPolicy: { maxInvariants: 4 },
      domainPriors: { entities: [{ id: "cart", name: "Cart" }] },
    });
    expect(isIgnoredRoute(profile, "/admin?tab=1")).toBe(true);
    expect(isIgnoredRoute(profile, "/cart")).toBe(false);
    const model = buildBlackBoxModel(snapshotEvidence(), profile, null);
    expect(model.views.some((view) => view.route === "/admin")).toBe(false);
    const candidates = deriveInvariantCandidates({
      model,
      arm: "black-box",
      brief: "Users must be able to save a book.",
      instruction: "Test forms",
      profile,
      profileHash: hashInvariantProfile(profile),
    });
    expect(candidates.length).toBeLessThanOrEqual(4);
  });

  test("keeps source invariants out of black-box derivations and uses them in white-box", () => {
    const black = deriveFor();
    const sourceClaims: SourceClaim[] = [{
      id: "api-01",
      kind: "api",
      subject: "POST /bookmarks",
      statement: "POST /bookmarks must keep its runtime contract.",
      provenance: "source",
      path: "app.ts",
      roleId: null,
      templateId: "differential.api_render",
      formulaText: null,
      confidence: "supported",
    }];
    const whiteModel = buildWhiteBoxModel({
      blackBox: snapshotEvidence(),
      changedFiles: ["app.ts"],
      diff: "diff --git a/app.ts b/app.ts",
      revision: "abc1234",
      base: "main",
      claims: sourceClaims,
    }, contractProfile(), { id: "shop", revision: "r3", hash: "a".repeat(64) });
    expect(whiteModel.capabilities.map((item) => item.id)).toContain("diff.changed");
    expect(whiteModel.capabilities.map((item) => item.id)).toContain("diff.revision");
    expect(whiteModel.capabilities.map((item) => item.id)).toContain("diff.base");
    expect(whiteModel.target.revision).toBe("abc1234");
    expect(whiteModel.target.base).toBe("main");
    expect(whiteModel.target.diffLines).toBeGreaterThan(0);
    const white = deriveInvariantCandidates({
      model: whiteModel,
      arm: "white-box",
      brief: "Users must be able to save a book.",
      instruction: "Test the API",
      profile: contractProfile(),
      profileHash: "a".repeat(64),
      sourceClaims,
    });
    expect(white.some((invariant) => invariant.provenance === "source")).toBe(true);
    const blackWithClaims = deriveInvariantCandidates({
      model: black.model,
      arm: "black-box",
      brief: "Users must be able to save a book.",
      instruction: "Test the API",
      profile: black.profile,
      profileHash: black.hash,
      sourceClaims,
    });
    expect(blackWithClaims.every((invariant) => invariant.provenance !== "source")).toBe(true);
    expect(blackWithClaims.every((invariant) =>
      isProvenanceAdmissible(invariant.provenance, "black-box")
    )).toBe(true);
  });

  test("trace regularities remain hypotheses until corroborated by an independent source", () => {
    const observations = [
      observationFromSymbols({ total: 26, other: 1 }),
      observationFromSymbols({ total: 26, other: 2 }),
      observationFromSymbols({ total: 26, other: 3 }),
    ];
    const profile = defaultInvariantProfile();
    const model = buildBlackBoxModel(snapshotEvidence(), profile, null);
    const trace = deriveInvariantCandidates({
      model,
      arm: "black-box",
      brief: "",
      instruction: "",
      profile,
      profileHash: null,
      observations,
    }).filter((invariant) => invariant.provenance === "trace");
    expect(trace.length).toBeGreaterThan(0);
    expect(trace.every((invariant) => invariant.confidence === "hypothesis")).toBe(true);
    const tracePolicy = provenancePolicy("trace");
    expect(tracePolicy.traceOnly).toBe(true);
    expect(findingPolicyForInvariant(trace[0] as Invariant, "black-box")
      .requiresFreshConfirmation).toBe(true);
    const source = manualInvariant({ provenance: "source", armVisibility: "white-box" });
    expect(isProvenanceAdmissible("source", "black-box")).toBe(false);
    expect(isProvenanceAdmissible("source", "white-box")).toBe(true);
    expect(armVisibilityFor("source")).toBe("white-box");
    expect(filterInvariantsForArm([source, manualInvariant()], "black-box").length).toBe(1);
    expect(findingPolicyForInvariant(source, "black-box").allowed).toBe(false);
  });
});

describe("validation, probes, evaluation and rendering", () => {
  test("skips invariants whose capabilities are absent and evaluates custom contracts", () => {
    const result = deriveFor();
    const custom = result.validated.accepted.find((invariant) =>
      invariant.id === "contract.cart-total-matches-items"
    );
    expect(custom).toBeDefined();
    if (custom === undefined) return;
    expect(validateInvariants([
      manualInvariant({
        id: "contract.missing",
        appliesWhen: {
          allCapabilities: ["missing"],
          anyCapabilities: [],
          noneCapabilities: [],
          requiredSymbols: [],
          responsive: null,
        },
      }),
    ], { model: result.model, arm: "black-box" }).skipped.length).toBe(1);
    const good = observationFromSymbols({
      cart: { total: 26, rows: [{ price: 2, quantity: 3 }, { price: 4, quantity: 5 }] },
    });
    expect(evaluateInvariant(custom, { observations: [good] }).status).toBe("held");
    const bad = observationFromSymbols({
      cart: { total: 27, rows: [{ price: 2, quantity: 3 }] },
    });
    expect(evaluateInvariant(custom, { observations: [bad] }).status).toBe("falsified");
    const incomplete = observationFromSymbols({ cart: { total: 27 } });
    expect(evaluateInvariant(custom, { observations: [incomplete] }).status)
      .toBe("unverifiable");
    expect(evaluateInvariant(custom, { observations: [observationFromSymbols({})] }).status)
      .toBe("unverifiable");
    expect(evaluateInvariant(custom, { observations: [], applicable: false }).status)
      .toBe("skipped");
  });

  test("skips invariants whose required symbols are not available", () => {
    const result = deriveFor();
    const missing = manualInvariant({
      id: "contract.missing-symbol",
      appliesWhen: {
        allCapabilities: [],
        anyCapabilities: [],
        noneCapabilities: [],
        requiredSymbols: ["not.extracted"],
        responsive: null,
      },
    });
    const validated = validateInvariants([missing], {
      model: result.model,
      arm: "black-box",
    });
    expect(validated.accepted.length).toBe(0);
    expect(validated.skipped[0]?.reason).toContain("missing required symbol");
  });

  test("ranks probes and produces a bounded coverage matrix", () => {
    const result = deriveFor();
    const tasks = planProbes(result.model, result.validated.accepted, {
      maxProbes: 5,
      maxActions: 20,
    });
    expect(tasks.length).toBeLessThanOrEqual(5);
    expect(tasks[0]?.invariantId).toBe("contract.cart-total-matches-items");
    expect(tasks.every((task) => task.cost.actions >= 0)).toBe(true);
    const matrix = buildCoverageMatrix(result.model, result.validated.accepted, {
      sessionId: "s-test",
    });
    expect(matrix.cells.length).toBeGreaterThan(5);
    expect(matrix.coveredCount + matrix.uncoveredCount).toBe(matrix.cells.length);
    expect(matrix.cells.some((cell) => cell.dimension === "capability")).toBe(true);
    expect(matrix.cells.some((cell) => cell.dimension === "invariant_kind")).toBe(true);
    const formCell = matrix.cells.find((cell) => cell.key === "capability:form");
    expect(formCell?.invariantIds.length).toBeGreaterThan(0);
    const roleCell = matrix.cells.find((cell) => cell.key === "role:admin");
    expect(roleCell?.invariantIds.length).toBeGreaterThan(0);
    const operationCell = matrix.cells.find((cell) => cell.key === "operation:operation.create");
    expect(operationCell?.invariantIds.length).toBeGreaterThan(0);
    const entityCell = matrix.cells.find((cell) => cell.dimension === "entity");
    expect(entityCell?.invariantIds.length).toBeGreaterThan(0);
    const fieldCell = matrix.cells.find((cell) => cell.dimension === "field");
    expect(fieldCell?.invariantIds.length).toBeGreaterThan(0);
    const smallProfile = parseInvariantProfile({
      version: 1,
      explorationPolicy: {
        breadth: 1,
        depth: 2,
        actionWeights: { snapshot: 5 },
      },
      contracts: [{
        id: "budget",
        statement: "value > 0",
        symbols: { value: { from: "literal", value: 1, type: "number" } },
      }],
    });
    const probes = planProbesForProfile(result.model, result.validated.accepted, smallProfile);
    expect(probes.length).toBeLessThanOrEqual(8);
    expect(probes.every((probe) => probe.cost.tokens > 0)).toBe(true);
  });

  test("renders invariant tasks without leaking source details into black-box prompts", () => {
    const result = deriveFor();
    const lines = renderInvariantTasks(result.validated.accepted, {
      maxTasks: 24,
      maxChars: 8_000,
      arm: "black-box",
    });
    expect(lines.join("\n")).toContain("contract.cart-total-matches-items");
    expect(lines.length).toBeLessThanOrEqual(24 * 3 + 1);
    const source = manualInvariant({
      id: "source.secret",
      provenance: "source",
      armVisibility: "white-box",
      statement: "src/private.ts must match runtime",
    });
    const blackRender = renderInvariantTasks([source], { arm: "black-box" }).join("\n");
    expect(blackRender).not.toContain("source.secret");
    const falsified = manualInvariant({
      id: "contract.initial-falsified",
      validationStatus: "falsified",
    });
    const taskText = renderInvariantTasks([falsified], { arm: "black-box" }).join("\n");
    expect(taskText).toContain("contract.initial-falsified");
    expect(taskText).toContain("FALSIFIED");
    expect(renderBoundaryGuidance(result.validated.accepted).join("\n")).toContain("form fields");
    expect(renderResponsivePromptLinesForViewports([
      { label: "mobile", width: 390, height: 844 },
    ]).join("\n")).toContain("390x844");
  });

  test("evaluates detector and layout oracles with typed observations", () => {
    const detector = manualInvariant({
      id: "runtime.page_error",
      provenance: "universal_runtime",
      oracle: { kind: "detector", detector: "page_error", tolerance: null },
      formula: null,
    });
    const layout = manualInvariant({
      id: "layout.overlap",
      oracle: { kind: "layout_issue", warning: "overlap", tolerance: null },
      formula: null,
    });
    const clean = observationFromSymbols({});
    expect(evaluateInvariant(detector, { observations: [clean] }).status).toBe("held");
    const broken = observationFromSymbols({}, { detectorKinds: ["page_error"] });
    expect(evaluateInvariant(detector, { observations: [broken] }).status).toBe("falsified");
    const overlap = observationFromSymbols({}, { layoutWarnings: ["overlap a b"] });
    expect(evaluateInvariant(layout, { observations: [overlap] }).status).toBe("falsified");
    expect(evaluateInvariants([detector, layout], { observations: [clean] }).length).toBe(2);
  });
});

describe("online invariant feedback and probe rendering", () => {
  test("allows falsified invariants to confirm and counts them as covered", () => {
    const falsified = manualInvariant({
      id: "contract.falsified",
      validationStatus: "falsified",
      appliesWhen: {
        allCapabilities: ["domain.entity.cart"],
        anyCapabilities: [],
        noneCapabilities: [],
        requiredSymbols: [],
        responsive: null,
      },
    });
    const decision = findingPolicyForInvariant(falsified, "black-box");
    expect(decision.allowed).toBe(true);
    expect(decision.requiresFreshConfirmation).toBe(true);
    const result = deriveFor();
    const matrix = buildCoverageMatrix(result.model, [falsified]);
    const cell = matrix.cells.find((item) => item.key === "capability:domain.entity.cart");
    expect(cell?.covered).toBe(true);
    expect(matrix.coveredCount).toBeGreaterThan(0);
  });

  test("renders probe plans and online falsification notices within bounds", () => {
    const result = deriveFor();
    const probes = planProbes(result.model, result.validated.accepted, { maxProbes: 4 });
    const plan = renderProbePlan(probes).join("\n");
    expect(plan).toContain("Probe plan");
    expect(plan).toContain(probes[0]?.id ?? "");
    expect(plan.length).toBeLessThanOrEqual(4_000);
    const notice = renderOnlineEvaluationNotice([{
      invariantId: "contract.falsified",
      status: "falsified",
      reason: "cart.total did not equal rows",
      failedIndex: null,
      symbolsUsed: ["cart.total"],
    }]).join("\n");
    expect(notice).toContain("ONLINE INVARIANT CHECK");
    expect(notice).toContain("contract.falsified");
    expect(renderOnlineEvaluationNotice([{
      invariantId: "contract.held",
      status: "held",
      reason: "expression evaluated to true",
      failedIndex: null,
      symbolsUsed: [],
    }])).toEqual([]);
  });

  test("applies review policy severity mapping and active waivers", () => {
    const invariant = manualInvariant({
      id: "contract.review",
      kind: "contract",
      profileId: "shop",
      profileRevision: "r3",
      profileHash: "c".repeat(64),
    });
    const profile = parseInvariantProfile({
      version: 1,
      reviewPolicy: {
        severityMapping: { contract: "blocker" },
        waivers: [
          {
            id: "waiver-active",
            invariantId: "contract.review",
            owner: "qa",
            expiresAt: "2026-12-31T00:00:00Z",
            reason: "accepted risk",
          },
        ],
      },
    });
    const now = Date.parse("2026-06-01T00:00:00Z");
    const waived = applyReviewPolicy({
      findings: [{
        id: "cand-01",
        title: "review finding",
        severity: "minor",
        steps: "",
        expected: "a",
        actual: "b",
        invariantId: invariant.id,
      }],
      candidates: [{ id: "cand-01", invariantId: invariant.id }],
      invariants: [invariant],
      profile,
      nowMs: now,
    });
    expect(waived.findings.length).toBe(0);
    expect(waived.waived).toBe(1);
    const afterExpiry = applyReviewPolicy({
      findings: [{
        id: "cand-01",
        title: "review finding",
        severity: "minor",
        steps: "",
        expected: "a",
        actual: "b",
        invariantId: invariant.id,
      }],
      candidates: [{ id: "cand-01", invariantId: invariant.id }],
      invariants: [invariant],
      profile,
      nowMs: Date.parse("2027-01-01T00:00:00Z"),
    });
    expect(afterExpiry.findings.length).toBe(1);
    expect(afterExpiry.findings[0]?.severity).toBe("blocker");
    expect(afterExpiry.waived).toBe(0);
  });

  test("merges runtime evaluations, trace inference and confirmed findings", () => {
    const profile = contractProfile();
    const binding = {
      id: profile.id,
      revision: profile.revision,
      hash: hashInvariantProfile(profile),
      config: profile,
      source: "file" as const,
    };
    const model = buildBlackBoxModel(snapshotEvidence(), profile, {
      id: profile.id,
      revision: profile.revision,
      hash: binding.hash,
    });
    const candidate = manualInvariant({
      id: "contract.cart-total-matches-items",
      validationStatus: "planned",
    });
    const observations = [
      observationFromSymbols({ stable: 7, cart: { total: 10, rows: [] } }),
      observationFromSymbols({ stable: 7, cart: { total: 11, rows: [] } }),
      observationFromSymbols({ stable: 7, cart: { total: 12, rows: [] } }),
    ];
    const feedback = applyRuntimeInvariants({
      model,
      arm: "black-box",
      binding,
      invariants: [candidate],
      evaluations: [{
        invariantId: "contract.cart-total-matches-items",
        status: "falsified",
        reason: "expression evaluated to false",
        failedIndex: null,
        symbolsUsed: ["cart.total"],
      }],
      observations,
    });
    expect(feedback.appliedEvaluations).toBe(1);
    expect(feedback.invariants[0]?.validationStatus).toBe("falsified");
    expect(feedback.addedTrace).toBeGreaterThan(0);
    expect(feedback.invariants.some((item) => item.provenance === "trace")).toBe(true);
    const finalized = finalizeInvariants(feedback.invariants, [{
      id: "cand-01",
      invariantId: "contract.cart-total-matches-items",
    }], {
      version: 1,
      mode: "ad-hoc",
      verdict: "failed",
      summary: "confirmed",
      claims: [],
      candidates: [{
        candidateId: "cand-01",
        title: "Cart mismatch",
        severity: "major",
        outcome: "confirmed",
        attempts: 2,
        reproduced: 2,
        deterministic: true,
        reason: "matched both replays",
      }],
      confirmedFindings: 1,
      quarantinedFindings: 0,
      detectorIssues: 0,
      coverageMet: false,
      budgetExhausted: false,
      runtimeBlocked: false,
    });
    expect(finalized[0]?.validationStatus).toBe("falsified");
  });
});

describe("planner priorities, coverage gaps and cross-lens links", () => {
  test("consumes probe and invariant priorities in planner directions", () => {
    const highInvariant = manualInvariant({
      id: "role_security.protected_route_auth.role-priority",
      kind: "role_security",
      scope: "role",
      templateId: "role_security.protected_route_auth",
      templatePack: "role_security",
    });
    const lowInvariant = manualInvariant({
      id: "collection.count_equals_rows.low",
      kind: "collection",
      scope: "query",
      templateId: "collection.count_equals_rows",
      templatePack: "collection",
    });
    const probes: ProbeTask[] = [
      {
        id: "probe.high",
        invariantId: highInvariant.id,
        title: "Protected route priority",
        kind: "role_security",
        priority: 18,
        rationale: "user contract",
        probe: makeProbe({ strategy: "Open protected route" }),
        cost: { actions: 2, tokens: 200 },
        coverageKeys: [],
        profileId: "default",
        profileRevision: "1",
        profileHash: null,
      },
      {
        id: "probe.low",
        invariantId: lowInvariant.id,
        title: "List count priority",
        kind: "collection",
        priority: 4,
        rationale: "template",
        probe: makeProbe({ strategy: "Count rows" }),
        cost: { actions: 2, tokens: 200 },
        coverageKeys: [],
        profileId: "default",
        profileRevision: "1",
        profileHash: null,
      },
    ];
    expect(probes[0]?.profileId).toBe("default");
    expect(probes[0]?.profileRevision).toBe("1");
    const plan = buildVerificationPlan({
      profile: null,
      kind: "explore",
      revision: null,
      base: null,
      targetMode: null,
      freshTargets: false,
      changedFiles: [],
      arms: ["black-box"],
      probes,
      invariants: [highInvariant, lowInvariant],
      maxSteps: 24,
    });
    const first = plan.directions[0];
    expect(first?.label).toBe("Auth and roles");
    expect(first?.probeTaskIds).toEqual(["probe.high"]);
    expect(first?.invariantIds).toEqual([highInvariant.id]);
    expect(first?.suggestedChecks).toContain("auth_boundary");
    expect(plan.directionStrategy).toContain("2 probe priority task(s)");
    const prompt = directionPromptLines(first as NonNullable<typeof first>).join("\n");
    expect(prompt).toContain("Prioritized probe tasks: probe.high");
    expect(prompt).toContain("Priority invariants: " + highInvariant.id);
  });

  test("isolates black-box plans from source-derived directions and probes", () => {
    const sourceInvariant = manualInvariant({
      id: "source.api-01",
      kind: "differential",
      templateId: "differential.api_contract",
      provenance: "source",
      armVisibility: "white-box",
    });
    const blackInvariant = manualInvariant({
      id: "operation.create.black",
      kind: "operation",
      provenance: "template_pack",
    });
    const probes: ProbeTask[] = [
      {
        id: "probe.source",
        invariantId: sourceInvariant.id,
        title: "Source API probe",
        kind: "differential",
        priority: 20,
        rationale: "source",
        probe: makeProbe({ strategy: "Call source API" }),
        cost: { actions: 1, tokens: 10 },
        coverageKeys: [],
        profileId: "default",
        profileRevision: "1",
        profileHash: null,
      },
      {
        id: "probe.black",
        invariantId: blackInvariant.id,
        title: "Black-box probe",
        kind: "operation",
        priority: 5,
        rationale: "template",
        probe: makeProbe({ strategy: "Click create" }),
        cost: { actions: 1, tokens: 10 },
        coverageKeys: [],
        profileId: "default",
        profileRevision: "1",
        profileHash: null,
      },
    ];
    const plan = buildVerificationPlan({
      profile: null,
      kind: "explore",
      revision: null,
      base: null,
      targetMode: null,
      freshTargets: false,
      changedFiles: ["src/source-api.ts"],
      arms: ["black-box", "white-box"],
      probes,
      invariants: [sourceInvariant, blackInvariant],
      maxSteps: 24,
    });
    const whiteDirections = plan.directions.filter((direction) => direction.arm === "white-box");
    expect(whiteDirections.some((direction) =>
      direction.probeTaskIds?.includes("probe.source") === true
    )).toBe(true);
    const blackPlan = planForArm(plan, "black-box");
    expect(blackPlan.directions.every((direction) => direction.arm === "black-box")).toBe(true);
    expect(blackPlan.changedFiles).toEqual([]);
    expect(blackPlan.impactedClaims).toEqual([]);
    expect(blackPlan.impactedRegressions).toEqual([]);
    expect(JSON.stringify(blackPlan)).not.toContain("source.api-01");
    expect(JSON.stringify(blackPlan)).not.toContain("src/source-api.ts");
    const whitePlan = planForArm(plan, "white-box");
    expect(whitePlan.directions.every((direction) => direction.arm === "white-box")).toBe(true);
  });

  test("reports coverage gaps and preserves provenance in cross-lens links", () => {
    const result = deriveFor();
    const custom = result.validated.accepted.find((invariant) =>
      invariant.id === "contract.cart-total-matches-items"
    );
    expect(custom).toBeDefined();
    const gaps = invariantCoverageGaps([custom as Invariant], []);
    expect(gaps.length).toBe(1);
    expect(gaps[0]?.invariantId).toBe(custom?.id);
    expect(gaps[0]?.reason).toContain("not evaluated");
    const held = evaluateInvariant(custom as Invariant, {
      observations: [observationFromSymbols({
        cart: { total: 26, rows: [{ price: 2, quantity: 3 }, { price: 4, quantity: 5 }] },
      })],
    });
    expect(invariantCoverageGaps([custom as Invariant], [held]).length).toBe(0);
    const blackSession = {
      id: "s-black-12345678",
      groupId: "g-links-12345678",
      arm: "black-box" as const,
      findings: [{
        id: "cand-01",
        title: "Cart total mismatch",
        severity: "major" as const,
        steps: "",
        expected: "total matches",
        actual: "total mismatch",
        invariantId: "contract.cart-total-matches-items",
        oracleSignature: "{\"kind\":\"invariant_expression\"}",
      }],
    } as unknown as SessionRecord;
    const whiteSession = {
      id: "s-white-12345678",
      groupId: "g-links-12345678",
      arm: "white-box" as const,
      findings: [{
        id: "cand-01",
        title: "Total equality violated",
        severity: "major" as const,
        steps: "",
        expected: "total matches",
        actual: "total mismatch",
        invariantId: "contract.cart-total-matches-items",
        oracleSignature: "{\"kind\":\"invariant_expression\"}",
      }],
    } as unknown as SessionRecord;
    const links = buildCrossLensLinks([blackSession, whiteSession], "g-links-12345678");
    expect(links.length).toBe(1);
    expect(links[0]).toMatchObject({
      groupId: "g-links-12345678",
      blackBoxSessionId: "s-black-12345678",
      whiteBoxSessionId: "s-white-12345678",
      match: "invariant",
      confidence: 1,
    });
    const titleOnly = linkCrossLensFindings([
      {
        sessionId: "s-b",
        groupId: "g-1",
        arm: "black-box",
        findingId: "f1",
        title: "Duplicate save creates two records",
        oracleSignature: "{a}",
        invariantId: null,
      },
      {
        sessionId: "s-w",
        groupId: "g-1",
        arm: "white-box",
        findingId: "f2",
        title: "duplicate save creates two records!",
        oracleSignature: "{b}",
        invariantId: null,
      },
    ]);
    expect(titleOnly[0]?.match).toBe("title");
    expect(buildCrossLensLinks([blackSession], "g-links-12345678")).toEqual([]);
    const planned = buildPlanningInvariants({
      binding: {
        id: "shop",
        revision: "r3",
        hash: hashInvariantProfile(contractProfile()),
        config: contractProfile(),
        source: "file",
      },
      arm: "black-box",
      targetId: "demo",
      targetName: "Demo",
      targetDescription: null,
      targetUrl: "http://demo.test/",
      instruction: "Test cart",
      source: null,
      revision: null,
      base: null,
    });
    expect(planned.probes.some((probe) =>
      probe.invariantId === "contract.cart-total-matches-items"
    )).toBe(true);
  });
});

describe("observer extraction and custom oracle integration", () => {
  test("derives meaningful generic runtime symbols for blank, loading and content pages", () => {
    expect(genericSnapshotSymbols({ elements: [], text: "" })).toEqual({
      "page.ready": false,
      "page.loading": false,
      "page.content": false,
    });
    expect(genericSnapshotSymbols({
      elements: [{ ref: "e1", role: "progressbar", label: "Loading", detail: "" }],
      text: "Loading",
    })).toEqual({ "page.ready": false, "page.loading": true, "page.content": false });
    expect(genericSnapshotSymbols({
      elements: [{ ref: "e1", role: "generic", label: "Loading...", detail: "" }],
      text: "Loading...",
    })).toEqual({ "page.ready": false, "page.loading": true, "page.content": false });
    expect(genericSnapshotSymbols({
      elements: [
        { ref: "e1", role: "progressbar", label: "Loading", detail: "" },
        { ref: "e2", role: "button", label: "Save", detail: "" },
      ],
      text: "Dashboard",
    })).toEqual({ "page.ready": false, "page.loading": true, "page.content": true });
    expect(genericSnapshotSymbols({
      elements: [{ ref: "e1", role: "button", label: "Help", detail: "" }],
      text: "Loading images is explained here.",
    })).toEqual({ "page.ready": true, "page.loading": false, "page.content": true });
    expect(genericSnapshotSymbols({
      elements: [{ ref: "e1", role: "button", label: "Save", detail: "" }],
      text: "Ready",
    })).toEqual({ "page.ready": true, "page.loading": false, "page.content": true });
    expect(genericSnapshotSymbols({
      elements: [{ ref: "e1", role: "status", label: "Saved", detail: "" }],
      text: "",
    })).toEqual({ "page.ready": true, "page.loading": false, "page.content": true });
    expect(genericSnapshotSymbols({
      elements: [{ ref: "e1", role: "alert", label: "Loading...", detail: "" }],
      text: "",
    })).toEqual({ "page.ready": false, "page.loading": true, "page.content": false });
  });

  test("extracts network, JSON pointer and header symbols from cached responses", () => {
    const records: NetworkResponseRecord[] = [];
    pushResponseRecord(records, {
      url: "http://demo.test/api/cart",
      path: "/api/cart",
      status: 200,
      headers: { "content-type": "application/json", "x-cart-total": "26" },
      body: JSON.stringify({ total: 26, rows: [{ price: 2 }] }),
    });
    const symbols = extractNetworkSymbols({
      total: { from: "json", path: "/api/cart", jsonPointer: "/total", type: "number" },
      rows: { from: "json", path: "/api/cart", jsonPointer: "/rows", type: "collection" },
      headerTotal: { from: "header", path: "/api/cart", header: "x-cart-total", type: "number" },
    }, records);
    expect(symbols["total"]).toBe(26);
    expect(symbols["rows"]).toEqual([{ price: 2 }]);
    expect(symbols["headerTotal"]).toBe("26");
    expect(extractNetworkSymbols({
      missing: { from: "json", path: "/missing", jsonPointer: "/x", type: "string" },
    }, records)["missing"]).toBeUndefined();
    const longPath = "/" + "a".repeat(400);
    expect(extractNetworkSymbols({
      long: { from: "json", path: longPath, type: "string" },
    }, records)["long"]).toBeUndefined();
  });

  test("accepts invariant_expression oracles and rejects malformed expressions", async () => {
    const oracle = parseOracle({
      kind: "invariant_expression",
      invariantId: "contract.cart-total-matches-items",
      expression: "cart.total == 26",
      tolerance: 0.01,
    });
    const snapshot = {
      url: "http://demo.test/cart",
      title: "Cart",
      elements: [],
      text: "Cart",
      symbols: { cart: { total: 26 } },
    };
    const matched = await evaluateOracle(oracle, {
      snapshot,
      detectors: { consoleErrors: [], pageErrors: [], httpErrors: [], requestFailures: [] },
    });
    expect(matched.passed).toBe(true);
    expect(matched.blocked).toBe(false);
    const missing = await evaluateOracle(oracle, {
      snapshot: { ...snapshot, symbols: {} },
      detectors: { consoleErrors: [], pageErrors: [], httpErrors: [], requestFailures: [] },
    });
    expect(missing.blocked).toBe(true);
    const collatedOracle = parseOracle({
      kind: "invariant_expression",
      invariantId: "contract.case",
      expression: 'name == "alpha"',
      collation: "case-insensitive",
    });
    const collated = await evaluateOracle(collatedOracle, {
      snapshot: { ...snapshot, symbols: { name: "ALPHA" } },
      detectors: { consoleErrors: [], pageErrors: [], httpErrors: [], requestFailures: [] },
    });
    expect(collated.passed).toBe(true);
    expect(() => parseOracle({
      kind: "invariant_expression",
      invariantId: "contract.x",
      expression: "1 +",
    })).toThrow();
  });

  test("referee quarantines a black-box candidate tied to a source-derived invariant", async () => {
    const artifactsDir = join(tempRoot, "referee-policy");
    mkdirSync(artifactsDir, { recursive: true });
    const invariant = manualInvariant({
      id: "source.only",
      provenance: "source",
      armVisibility: "white-box",
    });
    const result = await runReferee({
      sessionId: "s-policy-12345678",
      artifactsDir,
      mode: "ad-hoc",
      target: null,
      profile: null,
      scenario: [],
      scenarioOverflow: false,
      candidates: [{
        id: "cand-01",
        title: "Source-only finding",
        severity: "major",
        expected: "value",
        actual: "missing",
        oracle: { kind: "text_present", text: "value" },
        stepCount: 0,
        invariantId: invariant.id,
      }],
      invariants: [invariant],
      arm: "black-box",
      invariantProfile: { id: "shop", revision: "r3", hash: "b".repeat(64) },
      legacyFindings: [],
      detectors: { consoleErrors: [], pageErrors: [], httpErrors: [], requestFailures: [] },
      budgetExhausted: false,
      signal: new AbortController().signal,
    });
    expect(result.findings.length).toBe(0);
    expect(result.quarantinedFindings.length).toBe(1);
    expect(result.report.candidates[0]?.reason).toContain("not admissible");
    expect(result.quarantinedFindings[0]?.profileId).toBe("shop");
    expect(result.quarantinedFindings[0]?.profileRevision).toBe("r3");
    expect(result.quarantinedFindings[0]?.profileHash).toBe("b".repeat(64));
  });

  test("lets stored regressions pass policy when a derived invariant is absent", async () => {
    const artifactsDir = join(tempRoot, "referee-regression-policy");
    mkdirSync(artifactsDir, { recursive: true });
    const domRegression = createRegressionScenario({
      title: "DOM-derived regression",
      severity: "major",
      expected: "record appears",
      actual: "record missing",
      steps: [],
      oracle: parseOracle({ kind: "text_present", text: "record" }),
      sourceSessionId: "s-test-12345678",
      lastRevision: null,
      invariantId: "operation.create_appears.created-record",
      invariantProvenance: "DOM",
    });
    const sourceRegression = createRegressionScenario({
      title: "Source provenance regression",
      severity: "major",
      expected: "record appears",
      actual: "record missing",
      steps: [],
      oracle: parseOracle({ kind: "text_present", text: "record" }),
      sourceSessionId: "s-test-12345678",
      lastRevision: null,
      invariantId: "source.only",
      invariantProvenance: "source",
    });
    const result = await runReferee({
      sessionId: "s-regression-12345678",
      artifactsDir,
      mode: "ad-hoc",
      target: null,
      profile: null,
      scenario: [],
      scenarioOverflow: false,
      candidates: [],
      invariants: [],
      arm: "black-box",
      legacyFindings: [],
      regressionScenarios: [domRegression, sourceRegression],
      detectors: { consoleErrors: [], pageErrors: [], httpErrors: [], requestFailures: [] },
      budgetExhausted: false,
      signal: new AbortController().signal,
    });
    expect(result.report.candidates).toHaveLength(2);
    const domOutcome = result.report.candidates.find((item) =>
      item.candidateId === domRegression.id
    );
    const sourceOutcome = result.report.candidates.find((item) =>
      item.candidateId === sourceRegression.id
    );
    expect(domOutcome?.reason).toContain("fresh target unavailable");
    expect(domOutcome?.reason).not.toContain("unknown invariant");
    expect(sourceOutcome?.reason).toContain("not admissible");
  });

  test("propagates invariant collation from oracle-only candidate references", async () => {
    const artifactsDir = join(tempRoot, "referee-collation-policy");
    mkdirSync(artifactsDir, { recursive: true });
    const invariant = manualInvariant({
      id: "contract.case-insensitive",
      tags: ["collation:case-insensitive"],
    });
    const result = await runReferee({
      sessionId: "s-collation-12345678",
      artifactsDir,
      mode: "ad-hoc",
      target: null,
      profile: null,
      scenario: [],
      scenarioOverflow: false,
      candidates: [{
        id: "cand-case",
        title: "Case mismatch",
        severity: "major",
        expected: "alpha",
        actual: "ALPHA",
        oracle: {
          kind: "invariant_expression",
          invariantId: invariant.id,
          expression: 'name == "alpha"',
        },
        stepCount: 0,
      }],
      invariants: [invariant],
      arm: "black-box",
      legacyFindings: [],
      detectors: { consoleErrors: [], pageErrors: [], httpErrors: [], requestFailures: [] },
      budgetExhausted: false,
      signal: new AbortController().signal,
    });
    expect(result.quarantinedFindings[0]?.oracleSignature).toContain("case-insensitive");
  });

  test("merges crawled state graph nodes and edges into the software model", () => {
    const profile = contractProfile();
    const model = buildBlackBoxModel(snapshotEvidence(), profile, null);
    const graph = new StateGraph();
    const first = graph.recordState({
      url: "http://demo.test/books",
      title: "Books",
      elements: [],
      text: "Books",
    }, 1);
    const second = graph.recordState({
      url: "http://demo.test/books/new",
      title: "New book",
      elements: [],
      text: "New book",
    }, 2);
    graph.addEdge(first.node.id, second.node.id, "click", "{\"ref\":\"e1\"}", 2, true);
    const merged = modelWithStateGraph(model, graph.toSnapshot());
    expect(merged.states.length).toBeGreaterThan(model.states.length);
    expect(merged.transitions.some((item) => item.provenance === "trace")).toBe(true);
    expect(merged.states.every((item) => item.route !== null)).toBe(true);
    expect(merged.states.filter((item) => item.provenance === "trace")
      .every((item) => item.selfCheck !== null)).toBe(true);
    expect(merged.transitions.filter((item) => item.provenance === "trace")
      .every((item) => item.preconditions.length > 0 && item.postconditions.length > 0)).toBe(true);
  });

  test("builds and writes session invariant artifacts with profile provenance", () => {
    const profile = contractProfile();
    const binding = {
      id: profile.id,
      revision: profile.revision,
      hash: hashInvariantProfile(profile),
      config: profile,
      source: "file" as const,
    };
    const record = {
      id: "s-artifacts-12345678",
      targetId: "demo",
      targetName: "Demo",
      targetDescription: "Login credentials: admin / admin.",
      instruction: "Test cart and forms",
      targetUrl: "http://demo.test/",
      source: null,
    } as unknown as SessionRecord;
    const snapshot = snapshotEvidence().snapshot;
    const context = buildSessionInvariants({
      record,
      binding,
      snapshot,
      shellAvailable: true,
      arm: "black-box",
    });
    const initialContract = context.invariants.find((item) =>
      item.templateId === "profile.contract"
    );
    expect(initialContract).toBeDefined();
    expect(initialContract?.validationStatus).toBe("falsified");
    expect(context.model.profile?.hash).toBe(binding.hash);
    expect(profileStamp(binding)).toMatchObject({ id: "shop", revision: "r3" });
    const dir = join(tempRoot, "session-artifacts");
    mkdirSync(dir, { recursive: true });
    writeInvariantArtifacts(dir, record, context, "black-box", context.invariants, {
      observations: 2,
      evaluations: [{
        invariantId: "contract.cart-total-matches-items",
        status: "held",
        reason: "expression evaluated to true",
        failedIndex: null,
        symbolsUsed: ["cart"],
      }],
    });
    const modelArtifact = JSON.parse(readFileSync(join(dir, "model.json"), "utf8"));
    const invariantArtifact = JSON.parse(readFileSync(join(dir, "invariants.json"), "utf8"));
    expect(modelArtifact.profile.hash).toBe(binding.hash);
    expect(invariantArtifact.profile.hash).toBe(binding.hash);
    expect(invariantArtifact.arm).toBe("black-box");
    expect(invariantArtifact.invariants.length).toBe(context.invariants.length);
    expect(invariantArtifact.probes.length).toBeGreaterThan(0);
    expect(invariantArtifact.runtime.observations).toBe(2);
    expect(invariantArtifact.runtime.evaluations.held).toBe(1);
    expect(invariantArtifact.invariants.every((item: { readonly provenance: string }) =>
      item.provenance !== "source" && item.provenance !== "diff"
    )).toBe(true);
  });

  test("exports skip invariant_expression regressions instead of falsely passing", () => {
    const scenario = {
      id: "reg-invariant-12345678",
      title: "Custom invariant regression",
      severity: "major" as const,
      expected: "total matches",
      actual: "total mismatch",
      steps: [],
      oracle: {
        kind: "invariant_expression" as const,
        invariantId: "contract.cart",
        expression: "cart.total != 1",
      },
      sourceSessionId: "s-test-12345678",
      lastRevision: null,
      verdictAtCapture: "failed" as const,
      deterministic: true,
      invariantId: null,
      invariantProvenance: null,
      oracleSignature: null,
      profileId: null,
      profileRevision: null,
      profileHash: null,
    };
    expect(renderPlaywrightExport([scenario]))
      .toContain("invariant_expression oracle requires Replay");
    expect(renderPytestExport([scenario])).toContain("invariant_expression oracle requires Replay");
  });

  test("extracts spec-first source claims from changed files in white-box mode", () => {
    const repo = join(tempRoot, "source-project");
    mkdirSync(join(repo, ".replay", "target"), { recursive: true });
    writeFileSync(
      join(repo, "app.ts"),
      "app.post('/api/items', handler)\nconst schema = { email: { required: true } }\n",
    );
    writeFileSync(
      join(repo, "app.ts"),
      "app.post('/api/items', handler)\nconst schema = { email: { required: true } }\n" +
        "if (count < max) { return count }\n",
    );
    const realRepo = realpathSync(repo);
    const source = {
      repoRoot: realRepo,
      branch: "feature",
      revision: "abc123",
      baseBranch: "main",
      changedFiles: ["app.ts"],
      diffStat: " app.ts | 2 ++",
      diff: "diff --git a/app.ts b/app.ts",
      dirty: false,
      truncated: false,
    };
    const claims = extractSourceClaims(source);
    expect(claims.length).toBeGreaterThan(0);
    expect(claims.some((claim) =>
      claim.kind === "api" && claim.subject.includes("POST")
    )).toBe(true);
    expect(claims.some((claim) => claim.provenance === "diff")).toBe(true);
    expect(claims.some((claim) =>
      claim.kind === "branch" && claim.templateId === "differential.source_path"
    )).toBe(true);
    const apiClaim = claims.find((claim) => claim.kind === "api");
    expect(apiClaim?.entryPath).toBe("/api/items");
    const whiteModel = buildWhiteBoxModel({
      blackBox: snapshotEvidence(),
      changedFiles: ["app.ts"],
      diff: source.diff,
      revision: source.revision,
      base: source.baseBranch,
      claims,
    }, contractProfile(), null);
    const whiteInvariants = validateInvariants(
      deriveInvariantCandidates({
        model: whiteModel,
        arm: "white-box",
        brief: "Users must be able to save a book.",
        instruction: "Test the API",
        profile: contractProfile(),
        profileHash: null,
        sourceClaims: claims,
      }),
      { model: whiteModel, arm: "white-box" },
    ).accepted;
    expect(whiteInvariants.some((invariant) =>
      invariant.templateId === "differential.source_path"
    )).toBe(true);
    expect(whiteInvariants.some((invariant) =>
      invariant.templateId === "differential.api_render" &&
      invariant.probe.navigate === "/api/items"
    )).toBe(true);
    expect(profileExtractors(contractProfile()).cart).toBeDefined();
    expect(makeInvariant({
      id: "x.y",
      title: "x",
      kind: "contract",
      scope: "global",
      statement: "x == 1",
      formula: parseExpression("x == 1"),
      temporal: null,
      appliesWhen: {},
      provenance: "user_contract",
      confidence: "confirmed",
      validationStatus: "planned",
      armVisibility: "both",
      probe: makeProbe({ strategy: "check" }),
      oracle: { kind: "expression", tolerance: 0.01 },
      cost: { actions: 1, tokens: 10 },
      version: "1",
      templateId: "x.y",
      templatePack: "profile",
      profileId: "default",
      profileRevision: "1",
      profileHash: null,
      sourceRefs: [],
      symbols: [],
      tags: [],
    }).id).toBe("x.y");
  });

  test("reads changed diff hunks for spec claims instead of whole unchanged files", () => {
    const repo = join(tempRoot, "hunk-project");
    mkdirSync(repo, { recursive: true });
    const lines = Array.from({ length: 30 }, (_, index) => `const v${index} = ${index};`);
    lines[1] = "app.get('/unchanged-route', oldHandler);";
    lines[25] = "app.post('/changed-route', newHandler);";
    writeFileSync(join(repo, "app.ts"), `${lines.join("\n")}\n`);
    const source = {
      repoRoot: realpathSync(repo),
      branch: "feature",
      revision: "abc123",
      baseBranch: "main",
      changedFiles: ["app.ts"],
      diffStat: " app.ts | 2 +-",
      diff: [
        "diff --git a/app.ts b/app.ts",
        "--- a/app.ts",
        "+++ b/app.ts",
        "@@ -23,5 +23,5 @@",
        " const v22 = 22;",
        " const v23 = 23;",
        "-const v24 = 24;",
        "+const v25 = 25;",
        "-const old = 1;",
        "+app.post('/changed-route', newHandler);",
      ].join("\n"),
      dirty: false,
      truncated: false,
    };
    const claims = extractSourceClaims(source);
    expect(claims.some((claim) => claim.subject.includes("/changed-route"))).toBe(true);
    expect(claims.some((claim) => claim.subject.includes("/unchanged-route"))).toBe(false);
  });

  test("keeps parsing later hunks after added diff lines beginning with triple plus", () => {
    const repo = join(tempRoot, "hunk-plus-project");
    mkdirSync(repo, { recursive: true });
    const lines = Array.from({ length: 40 }, (_, index) => `const v${index} = ${index};`);
    lines[29] = "app.get('/late', handler);";
    writeFileSync(join(repo, "app.ts"), `${lines.join("\n")}\n`);
    const source = {
      repoRoot: realpathSync(repo),
      branch: "feature",
      revision: "abc123",
      baseBranch: "main",
      changedFiles: ["app.ts"],
      diffStat: " app.ts | 2 +-",
      diff: [
        "diff --git a/app.ts b/app.ts",
        "--- a/app.ts",
        "+++ b/app.ts",
        "@@ -1,1 +1,2 @@",
        " const v0 = 0;",
        "+++ added-marker-line",
        "@@ -27,4 +28,4 @@",
        " const v28 = 28;",
        " const v29 = 29;",
        "+app.get('/late', handler);",
      ].join("\n"),
      dirty: false,
      truncated: false,
    };
    const claims = extractSourceClaims(source);
    expect(claims.some((claim) => claim.subject.includes("GET /late"))).toBe(true);
  });
});


function liveCartProfile() {
  return parseInvariantProfile({
    version: 1,
    id: "cart-live",
    revision: "r1",
    domainPriors: {
      entities: [{ id: "cart", name: "Cart", fields: [{ name: "total", type: "money" }] }],
    },
    extractors: {
      "cart.submit": { from: "aria", role: "button", label: "Place order", type: "string" },
    },
    contracts: [{
      id: "cart-total-matches-items",
      capability: "domain.entity.cart",
      provenance: "user_contract",
      symbols: {
        "cart.total": { from: "dom", selector: "[data-testid=cart-total]", type: "money" },
        "cart.rows": {
          from: "dom",
          selector: "[data-testid=cart-row]",
          type: "collection",
          fields: {
            price: {
              from: "dom",
              selector: "[data-price]",
              attribute: "data-price",
              type: "money",
            },
            quantity: {
              from: "dom",
              selector: "[data-quantity]",
              attribute: "data-quantity",
              type: "integer",
            },
          },
        },
      },
      statement: "cart.total == sum(cart.rows, row => row.price * row.quantity)",
      oracle: { kind: "expression", compare: "numeric_equals", tolerance: 0.01 },
      probe: { navigate: "/cart", actions: [{ kind: "snapshot" }] },
    }],
  });
}

function liveCartPage(): Response {
  const html = "<html><head><title>Cart</title></head><body>" +
    "<div data-testid=\"cart-total\">999</div>" +
    "<div data-testid=\"cart-row\">" +
    "<span data-price=\"2\" data-quantity=\"3\">x</span></div>" +
    "<button>Place order</button></body></html>";
  return new Response(html, { headers: { "content-type": "text/html; charset=utf-8" } });
}

function liveCartModel(prompts: string[]): MockLanguageModelV4 {
  const planCall = {
    type: "tool-call" as const,
    toolCallId: "call-1",
    toolName: "submit_discovery_plan",
    input: JSON.stringify({ checks: [{
      id: "load-clean",
      goal: "Confirm the cart page loads.",
      template: "load_clean",
      symbols: ["page: Cart"],
      steps: ["Snapshot the page."],
      priority: 1,
    }] }),
  };
  const snapshotCall = {
    type: "tool-call" as const,
    toolCallId: "call-2",
    toolName: "snapshot",
    input: "{}",
  };
  const findingCall = {
    type: "tool-call" as const,
    toolCallId: "call-3",
    toolName: "propose_finding",
    input: JSON.stringify({
      title: "Cart total does not match lines",
      severity: "major",
      expected: "Total equals sum of rows",
      actual: "Total is 999 while rows sum to 6",
      invariantId: "contract.cart-total-matches-items",
      oracle: {
        kind: "invariant_expression",
        invariantId: "contract.cart-total-matches-items",
        expression: "cart.total != sum(cart.rows, r => r.price * r.quantity)",
        tolerance: 0.01,
      },
    }),
  };
  const finishCall = {
    type: "tool-call" as const,
    toolCallId: "call-4",
    toolName: "finish",
    input: JSON.stringify({ status: "failed", summary: "Cart mismatch", findings: [] }),
  };
  return new MockLanguageModelV4({
    doGenerate: async (options) => {
      prompts.push(JSON.stringify(options.prompt));
      const content = prompts.length === 1 ? [planCall] :
        prompts.length === 2 ? [snapshotCall] :
          prompts.length === 3 ? [findingCall] : [finishCall];
      return {
        content,
        finishReason: { unified: "tool-calls" as const, raw: undefined },
        usage: {
          inputTokens: { total: 10, noCache: 10, cacheRead: undefined, cacheWrite: undefined },
          outputTokens: { total: 5, text: 5, reasoning: undefined },
        },
        warnings: [],
      } as never;
    },
  });
}

async function runLiveCartAgent(
  port: number,
  browser: BrowserDriver,
  profile: ReturnType<typeof liveCartProfile>,
  snapshot: Awaited<ReturnType<BrowserDriver["launch"]>>,
  probes: readonly ProbeTask[],
  prompts: string[],
  events: Array<{ readonly type: string }>,
): ReturnType<typeof runAgent> {
  return await runAgent({
    sessionId: "s-live-12345678",
    instruction: "Test the cart",
    targetUrl: `http://127.0.0.1:${port}/cart`,
    targetName: "Cart",
    targetDescription: null,
    source: {
      repoRoot: "/tmp/replay-live-source",
      branch: "feature/cart",
      revision: "abcdef0",
      baseBranch: "main",
      changedFiles: ["src/private-secret-route.ts"],
      diffStat: "1 file changed",
      diff: "+export const secretRoute = '/private-source-only';",
      dirty: false,
      truncated: false,
    },
    maxSteps: 8,
    model: "zai/glm-4.7",
    languageModel: liveCartModel(prompts),
    signal: new AbortController().signal,
    browser,
    shell: null,
    initialSnapshot: snapshot,
    discoveryEnabled: true,
    arm: "black-box",
    invariantProfile: profile,
    invariantProfileHash: hashInvariantProfile(profile),
    targetProbes: probes,
    state: { load: () => null, save: () => {} },
    onEvent: (type) => events.push({ type }),
  });
}

function progressbarSnapshotBody(path: string): string {
  const progressbars = Array.from({ length: 95 }, (_, index) =>
    `<div role="progressbar" aria-label="Loading ${index}"></div>`
  ).join("");
  const nested = "<div>".repeat(12) +
    "<div role=\"progressbar\" aria-label=\"Loading\"></div>" + "</div>".repeat(12);
  if (path === "/hidden") {
    return "<main>Ready content</main><div style=\"display:none\">" +
      "<div role=\"progressbar\" aria-label=\"Loading\"></div></div>";
  }
  if (path === "/deep") {
    return `<main>Ready content</main><div style="display:none">${nested}</div>`;
  }
  if (path === "/many") return progressbars + "<button>Save</button>";
  if (path === "/buttons") {
    return Array.from({ length: 85 }, (_, index) => `<button>B${index}</button>`).join("");
  }
  if (path === "/busy") return "<div aria-busy=\"true\">Fetching data...</div>";
  return "<div role=\"progressbar\" aria-label=\"Loading\"></div>";
}

describe("live replay browser integration", () => {
  test.skipIf(!chromiumStatus().installed)(
    "extracts custom symbols, evaluates contracts and records expression oracles",
    async () => {
    const profile = liveCartProfile();
    const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: liveCartPage });
    const artifactsDir = join(tempRoot, "live-browser");
    mkdirSync(artifactsDir, { recursive: true });
    const browser = new BrowserDriver({
      targetUrl: `http://127.0.0.1:${server.port}/cart`,
      sessionId: "s-live-12345678",
      artifactsDir,
      recording: "fast",
      symbolExtractors: profileExtractors(profile),
      onLog: () => {},
    });
    const probes: ProbeTask[] = [{
      id: "probe.contract.cart-total-matches-items",
      invariantId: "contract.cart-total-matches-items",
      title: "Cart total matches rows",
      kind: "contract",
      priority: 10,
      rationale: "user contract",
      probe: makeProbe({ strategy: "Read the cart total and rows", navigate: "/cart" }),
      cost: { actions: 2, tokens: 200 },
      coverageKeys: [],
      profileId: profile.id,
      profileRevision: profile.revision,
      profileHash: hashInvariantProfile(profile),
    }];
    const prompts: string[] = [];
    const events: Array<{ readonly type: string }> = [];
    try {
      const snapshot = await browser.launch();
      expect(snapshot.symbols?.["cart.total"]).toBe(999);
      expect(snapshot.symbols?.["cart.rows"]).toEqual([{ price: 2, quantity: 3 }]);
      expect(snapshot.symbols?.["cart.submit"]).toBe("Place order");
      const result = await runLiveCartAgent(
        server.port ?? 0, browser, profile, snapshot, probes, prompts, events,
      );
      expect(result.candidates.length).toBe(1);
      expect(result.candidates[0]?.invariantId).toBe("contract.cart-total-matches-items");
      expect(result.candidates[0]?.oracle.kind).toBe("invariant_expression");
      expect(prompts[0]).toContain("contract.cart-total-matches-items");
      expect(prompts[0]).toContain("Target-derived invariants");
      expect(prompts[0]).toContain("Probe plan");
      expect(prompts[0]).toContain("probe.contract.cart-total-matches-items");
      expect(prompts.some((prompt) => prompt.includes("ONLINE INVARIANT CHECK"))).toBe(true);
      expect(prompts.join("\n")).not.toContain("private-secret-route");
      expect(prompts.join("\n")).not.toContain("private-source-only");
      expect(events.some((event) => event.type === "invariant_evaluation")).toBe(true);
      expect(result.observations.length).toBeGreaterThan(0);
      expect(result.invariantEvaluations.some((evaluation) =>
        evaluation.invariantId === "contract.cart-total-matches-items" &&
        evaluation.status === "falsified"
      )).toBe(true);
      expect(defaultProfile().id).toBe("default");
    } finally {
      await browser.close().catch(() => undefined);
      server.stop(true);
    }
  }, 120_000);

  test.skipIf(!chromiumStatus().installed)(
    "captures bare progressbar roles as loading snapshots",
    async () => {
      const server = Bun.serve({
        port: 0,
        hostname: "127.0.0.1",
        fetch(request) {
          const path = new URL(request.url).pathname;
          return new Response(`<html><body>${progressbarSnapshotBody(path)}</body></html>`, {
            headers: { "content-type": "text/html; charset=utf-8" },
          });
        },
      });
      const artifactsDir = join(tempRoot, "progressbar-snapshot");
      mkdirSync(artifactsDir, { recursive: true });
      const browser = new BrowserDriver({
        targetUrl: `http://127.0.0.1:${server.port}/`,
        sessionId: "s-progress-12345678",
        artifactsDir,
        recording: "fast",
        onLog: () => {},
      });
      try {
        const snapshot = await browser.launch();
        expect(snapshot.elements.some((element) => element.role === "progressbar")).toBe(true);
        expect(snapshot.symbols?.["page.loading"]).toBe(true);
        expect(snapshot.symbols?.["page.ready"]).toBe(false);
        expect(snapshot.symbols?.["page.content"]).toBe(false);
        const hidden = await browser.execute("navigate", {
          url: `http://127.0.0.1:${server.port}/hidden`,
        }, 1);
        expect(hidden.snapshot?.symbols?.["page.loading"]).toBe(false);
        expect(hidden.snapshot?.symbols?.["page.ready"]).toBe(true);
        expect(hidden.snapshot?.symbols?.["page.content"]).toBe(true);
        const many = await browser.execute("navigate", {
          url: `http://127.0.0.1:${server.port}/many`,
        }, 2);
        expect(many.snapshot?.elements.some((element) => element.label === "Save")).toBe(true);
        expect(many.snapshot?.elements.filter((element) => element.role === "progressbar").length)
          .toBeLessThanOrEqual(8);
        const busy = await browser.execute("navigate", {
          url: `http://127.0.0.1:${server.port}/busy`,
        }, 3);
        expect(busy.snapshot?.symbols?.["page.loading"]).toBe(true);
        expect(busy.snapshot?.symbols?.["page.ready"]).toBe(false);
        const deep = await browser.execute("navigate", {
          url: `http://127.0.0.1:${server.port}/deep`,
        }, 4);
        expect(deep.snapshot?.symbols?.["page.loading"]).toBe(false);
        expect(deep.snapshot?.symbols?.["page.ready"]).toBe(true);
        const buttons = await browser.execute("navigate", {
          url: `http://127.0.0.1:${server.port}/buttons`,
        }, 5);
        expect(buttons.snapshot?.elements.length).toBe(85);
        expect(buttons.snapshot?.elements.some((element) => element.label === "B84")).toBe(true);
      } finally {
        await browser.close().catch(() => undefined);
        server.stop(true);
      }
    },
    120_000,
  );

  test.skipIf(!chromiumStatus().installed)(
    "blocks clicks and back navigation to profile-ignored routes",
    async () => {
      const server = Bun.serve({
        port: 0,
        hostname: "127.0.0.1",
        fetch(request) {
          const url = new URL(request.url);
          if (url.pathname === "/admin") {
            return new Response("<html><body><h1>Admin</h1></body></html>", {
              headers: { "content-type": "text/html; charset=utf-8" },
            });
          }
          return new Response(
            "<html><body><a href=\"/admin\">Admin</a>" +
              "<button onclick=\"location.href='/admin'\">Go Admin</button>" +
              "<p>Home</p></body></html>",
            { headers: { "content-type": "text/html; charset=utf-8" } },
          );
        },
      });
      const artifactsDir = join(tempRoot, "ignored-route-browser");
      mkdirSync(artifactsDir, { recursive: true });
      const browser = new BrowserDriver({
        targetUrl: `http://127.0.0.1:${server.port}/`,
        sessionId: "s-ignored-12345678",
        artifactsDir,
        recording: "fast",
        isIgnoredRoute: (route) => route === "/admin",
        onLog: () => {},
      });
      try {
        const snapshot = await browser.launch();
        const link = snapshot.elements.find((element) => element.role === "link");
        expect(link).toBeDefined();
        const outcome = await browser.execute(
          "click",
          { ref: link?.ref ?? "e0", targetRole: link?.role, targetLabel: link?.label },
          1,
        );
        expect(outcome.ok).toBe(false);
        expect(outcome.error ?? "").toContain("ignored");
        const denied = await browser.execute("navigate", { url: "/admin" }, 2);
        expect(denied.ok).toBe(false);
        expect(denied.error ?? "").toContain("ignored");
        const goAdmin = snapshot.elements.find((element) =>
          element.role === "button" && element.label.includes("Go Admin")
        );
        expect(goAdmin).toBeDefined();
        const jsNav = await browser.execute(
          "click",
          { ref: goAdmin?.ref ?? "e0", targetRole: "button", targetLabel: goAdmin?.label },
          3,
        );
        expect(jsNav.ok).toBe(false);
        expect(jsNav.error ?? "").toContain("ignored");
        expect(jsNav.snapshot?.url ?? "").not.toContain("/admin");
      } finally {
        await browser.close().catch(() => undefined);
        server.stop(true);
      }
    },
    120_000,
  );
});

describe("invariant profile HTTP API", () => {
  test("writes and reads target invariant profiles through the runtime route", async () => {
    const root = join(tempRoot, "api-project");
    mkdirSync(join(root, ".replay", "target"), { recursive: true });
    writeFileSync(join(root, ".replay", "target", "Dockerfile"), "FROM scratch\n");
    writeFileSync(join(root, ".replay", "target.json"), JSON.stringify({
      version: 1,
      id: "api-invariant-profile",
      name: "API invariant profile",
      build: { kind: "dockerfile", dockerfile: ".replay/target/Dockerfile", context: "." },
      entryPort: 8080,
      health: { path: "/", expectStatus: 200 },
    }));
    const targets = new TargetStore(join(tempRoot, "profile-targets.json"));
    const target = targets.create({
      name: "Profile target",
      url: "http://127.0.0.1:50800/",
      repoRoot: root,
    });
    const store = new SessionStore(join(tempRoot, "profile-sessions"));
    const handler = createHandler({ targets, store });
    const put = await handler(new Request(
      `http://127.0.0.1:4174/api/targets/${target.id}/invariant-profile`,
      {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          version: 1,
          id: "shop",
          revision: "r5",
          contracts: [{ id: "positive", statement: "value > 0" }],
        }),
      },
    ));
    expect(put.status).toBe(200);
    const putBody = await put.json() as { readonly hash: string; readonly revision: string };
    expect(putBody.hash.length).toBe(64);
    expect(putBody.revision).toBe("r5");
    const get = await handler(new Request(
      `http://127.0.0.1:4174/api/targets/${target.id}/invariant-profile`,
    ));
    expect(get.status).toBe(200);
    const getBody = await get.json() as {
      readonly effective: { readonly contracts: unknown[] };
      readonly source: string;
    };
    expect(getBody.effective.contracts.length).toBe(1);
    expect(getBody.source).toBe("file");
    const bad = await handler(new Request(
      `http://127.0.0.1:4174/api/targets/${target.id}/invariant-profile`,
      {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ version: 1, contracts: [{ id: "bad", statement: "1 +" }] }),
      },
    ));
    expect(bad.status).toBe(400);
  });

  test("exposes cross-lens finding links for a session group", async () => {
    const root = join(tempRoot, "links-api");
    mkdirSync(root, { recursive: true });
    const targets = new TargetStore(join(tempRoot, "links-targets.json"));
    const store = new SessionStore(join(tempRoot, "links-sessions"));
    const handler = createHandler({ targets, store });
    const base = {
      instruction: "test",
      targetUrl: "http://127.0.0.1:50800/",
      maxSteps: 4,
      targetRoot: null,
      targetInstance: null,
      model: "zai/glm-4.7",
      status: "completed" as const,
      verdict: "failed" as const,
      summary: null,
      error: null,
      startedAt: 1,
      finishedAt: 2,
      durationMs: 1,
      stepCount: 0,
      artifacts: { video: null, trace: null, telemetry: null },
    };
    const groupId = "g-links-12345678";
    const black = {
      ...base,
      id: "s-black-12345678",
      groupId,
      arm: "black-box",
      findings: [{
        id: "cand-01",
        title: "Cart total mismatch",
        severity: "major",
        steps: "",
        expected: "total matches",
        actual: "mismatch",
        invariantId: "contract.cart",
        oracleSignature: "{same}",
      }],
    } as unknown as SessionRecord;
    const white = {
      ...base,
      id: "s-white-12345678",
      groupId,
      arm: "white-box",
      findings: [{
        id: "cand-01",
        title: "Cart total mismatch",
        severity: "major",
        steps: "",
        expected: "total matches",
        actual: "mismatch",
        invariantId: "contract.cart",
        oracleSignature: "{same}",
      }],
    } as unknown as SessionRecord;
    store.create(black);
    store.create(white);
    const response = await handler(new Request(
      `http://127.0.0.1:4174/api/groups/${groupId}/cross-lens-links`,
    ));
    expect(response.status).toBe(200);
    const body = await response.json() as {
      readonly links: readonly { readonly match: string }[];
    };
    expect(body.links.length).toBe(1);
    expect(body.links[0]?.match).toBe("invariant");
  });
});
