import { access, readFile, readdir } from "node:fs/promises";
import { isDeepStrictEqual } from "node:util";
import { Validator } from "@seriousme/openapi-schema-validator";
import { parseDocument } from "yaml";
import { isNodeCliArtifact } from "./node-cli-artifact-policy.mjs";
import { nativeBuildPlan } from "./native-build-policy.mjs";

const failures = [];

try {
  await access(new URL("../judge/scenarios.json", import.meta.url));
  failures.push("judge/scenarios.json must remain absent; executable judge coverage belongs in judge/run.mjs");
} catch (error) {
  if (error?.code !== "ENOENT") failures.push(`judge/scenarios.json could not be checked: ${error.message}`);
}

function check(condition, message) {
  if (!condition) failures.push(message);
}

function equal(actual, expected, message) {
  check(JSON.stringify(actual) === JSON.stringify(expected), `${message}: expected ${JSON.stringify(expected)}, received ${JSON.stringify(actual)}`);
}

const openapiText = await readFile(new URL("../contracts/kisnet/openapi.yaml", import.meta.url), "utf8");
const schemaValidation = await new Validator().validate(openapiText);
if (!schemaValidation.valid) {
  const errors = typeof schemaValidation.errors === "string" ? [schemaValidation.errors] : schemaValidation.errors;
  for (const error of errors || []) {
    failures.push(`OpenAPI 3.1 schema: ${error.instancePath || "/"} ${error.message || String(error)}`);
  }
}
const document = parseDocument(openapiText, { prettyErrors: true, strict: true, uniqueKeys: true });
for (const error of document.errors) failures.push(`OpenAPI YAML: ${error.message}`);
const contract = document.toJS();

check(contract?.openapi === "3.1.0", "OpenAPI contract must declare version 3.1.0");
equal(contract?.servers, [{ url: "https://kis-net.kr", description: "Observed KIS-NET mobile source origin" }], "OpenAPI must allow exactly one source origin");
check(contract?.["x-ytm-authority"]?.role === "sole-external-http-wire-authority", "OpenAPI must declare its wire-authority role");

const expectedOperations = [
  {
    path: "/rateInfo/ytmMatrixMobileInitList.do",
    operationId: "initializeYtmMatrix",
    serviceId: "search",
    outDatasets: "ds_tymSort=output1 ds_list=output2",
    selectedDataset: "output1",
    rowSchema: "#/components/schemas/KindRow",
    searchKind: { value: "10" }
  },
  {
    path: "/rateInfo/ytmMatrixMobileList.do",
    operationId: "listYtmMatrix",
    serviceId: "search1",
    outDatasets: "ds_list=output1",
    selectedDataset: "output1",
    rowSchema: "#/components/schemas/MatrixRow",
    searchKind: { valueFrom: "sourceKindCode" }
  }
];
equal(Object.keys(contract?.paths || {}), expectedOperations.map(({ path }) => path), "OpenAPI paths must remain narrow and ordered");
for (const expected of expectedOperations) {
  const pathItem = contract?.paths?.[expected.path];
  equal(Object.keys(pathItem || {}), ["post"], `${expected.path} must expose POST only`);
  const operation = pathItem?.post;
  check(operation?.operationId === expected.operationId, `${expected.path} must preserve operationId ${expected.operationId}`);
  check(operation?.requestBody?.required === true, `${expected.path} request body must be required`);
  equal(Object.keys(operation?.requestBody?.content || {}), ["text/xml; charset=UTF-8"], `${expected.path} request media type must be exact`);
  equal(Object.keys(operation?.responses || {}), ["200", "default"], `${expected.path} must distinguish HTTP 200 from all transport failures`);
  const request = operation?.["x-ytm-nexacro-request"];
  check(request?.serviceId === expected.serviceId, `${expected.path} must preserve serviceId ${expected.serviceId}`);
  check(request?.endpoint === expected.path, `${expected.path} request projection must preserve its endpoint`);
  check(request?.inDatasets === "ds_search=ds_search gds_tranInfo=gds_tranInfo", `${expected.path} must preserve both input datasets`);
  check(request?.outDatasets === expected.outDatasets, `${expected.path} must preserve its output mapping`);
  equal(request?.search?.orderedColumns, [
    { id: "pageIndex", type: "STRING", size: 256, value: "1" },
    { id: "pageSize", type: "STRING", size: 256, value: "10" },
    { id: "pageUnit", type: "STRING", size: 256, value: "10" },
    { id: "calBaseDt", type: "STRING", size: 256, valueFrom: "baseDateCompact" },
    { id: "cboYtmSort", type: "STRING", size: 256, ...expected.searchKind }
  ], `${expected.path} must preserve exact ordered search columns`);
  equal(request?.transaction?.orderedColumns, [
    { id: "svcID", type: "STRING", size: 32, value: expected.serviceId },
    { id: "URL", type: "STRING", size: 32, value: expected.path },
    { id: "inDatasets", type: "STRING", size: 32, value: "ds_search=ds_search gds_tranInfo=gds_tranInfo" },
    { id: "outDatasets", type: "STRING", size: 32, value: expected.outDatasets },
    { id: "browserType", type: "STRING", size: 32, value: "Chrome" }
  ], `${expected.path} must preserve exact ordered transaction columns`);
  const response = operation?.["x-ytm-nexacro-response"];
  check(response?.selectedDataset === expected.selectedDataset, `${expected.path} must select ${expected.selectedDataset}`);
  check(response?.rowSchema === expected.rowSchema, `${expected.path} must preserve its open row schema`);
  check(response?.emptyRows === "source-data-unavailable", `${expected.path} must classify an empty selected dataset explicitly`);
}

const profile = contract?.["x-ytm-nexacro-profile"];
check(profile?.namespace === "http://www.nexacroplatform.com/platform/dataset", "Nexacro namespace must be explicit");
check(profile?.response?.xmlVersion === "1.0", "responses must remain XML 1.0");
check(profile?.response?.encoding === "UTF-8", "responses must remain strict UTF-8");
check(profile?.response?.maxDecompressedBodyBytes === 1_048_576, "response byte limit must remain 1 MiB decompressed");
check(profile?.response?.maxElementDepth === 64 && profile?.response?.rootDepth === 1, "response depth boundary must remain 64 with root at depth 1");
check(profile?.response?.doctype === "forbidden" && profile?.response?.externalResourceResolution === "forbidden", "DTD and external resource handling must remain fail-closed");
check(profile?.response?.parameters?.ErrorCode?.cardinality === "exactly-one", "Nexacro ErrorCode must be singular and required");
check(profile?.response?.directChildRules?.columnInfo === "allowed-and-ignored", "response ColumnInfo metadata must remain non-authoritative");
equal(profile?.response?.interpretationOrder, ["transport-and-body-bounds", "xml-well-formedness-and-profile", "protocol-status", "selected-dataset"], "protocol status must precede selected-dataset interpretation");
check(profile?.request?.declaration === "required" && profile?.request?.bom === "forbidden", "request XML declaration and BOM policy must remain exact");
check(profile?.request?.directChildRules?.columns === "exact-order-matching-column-info", "request serialization must preserve exact column order");
check(profile?.transport?.requestHeaders?.Accept === "text/xml, */*", "request Accept header must remain exact");
check(profile?.transport?.requestDeadlineMilliseconds === 20_000, "request deadline must remain bounded at 20 seconds");
check(profile?.transport?.redirects === "forbidden", "redirects must remain forbidden");
check(profile?.transport?.defaultAutomaticRetries === 2 && profile?.transport?.defaultMaxAttempts === 3, "default remains one initial attempt plus two retries");
check(profile?.transport?.maximumAutomaticRetries === 10 && profile?.transport?.maximumAttempts === 11, "configurable retries remain bounded");
equal(profile?.transport?.retryOperations, ["initializeYtmMatrix", "listYtmMatrix"], "only the two read-only lookups may replay");
equal(profile?.transport?.retryableStatuses, [408, 429, 500, 502, 503, 504], "HTTP retry eligibility must remain explicit");
check(isDeepStrictEqual(profile?.transport?.retryBackoff, {kind: "exponential-full-jitter", defaultBaseMilliseconds: 500, defaultMaximumMilliseconds: 1000, defaultCapsMilliseconds: [500, 1000], zeroBackoff: "allowed", maximumBelowBase: "forbidden", retryAfter: "delta-seconds-or-http-date-not-before"}), "retry waits must honor bounded jitter and provider guidance");
check(profile?.transport?.defaultRetrievalTimeoutMilliseconds === 1_800_000, "default retrieval deadline must remain finite at 30 minutes");
check(profile?.transport?.retrievalDeadlineScope === "invocation-source-calls-combined-retry-pacing-waits-and-cooperative-normalization", "retrieval budget must span the invocation");

check(isDeepStrictEqual(profile?.transport?.pacing, {defaultMinimumIntervalMilliseconds: 0, scope: "invocation-physical-attempt-starts", firstAttempt: "immediate", combinedWait: "latest-of-pacing-jitter-and-provider-guidance", afterFinalAttempt: "no-wait", customTransports: "own-attempt-policy"}), "pacing must preserve first/final attempt and custom-transport semantics");
check(profile?.transport?.requestPolicySchema === "#/components/schemas/RetrievalRequestPolicy", "request controls must reference their local schema");
check(profile?.transport?.statisticsSchema === "#/components/schemas/RetrievalStatistics", "statistics must reference their metadata-only schema");
const requestPolicy = contract?.components?.schemas?.RetrievalRequestPolicy;
check(isDeepStrictEqual(requestPolicy?.properties, {
  maxRetries: {type: "integer", minimum: 0, maximum: 10, default: 2},
  baseBackoffMs: {type: "integer", minimum: 0, default: 500},
  maxBackoffMs: {type: "integer", minimum: 0, default: 1000},
  minRequestIntervalMs: {type: "integer", minimum: 0, default: 0}
}), "request option schema must distinguish defaults and configurable bounds");
check(requestPolicy?.additionalProperties === false, "policy schema stays closed");
const statistics = contract?.components?.schemas?.RetrievalStatistics;
const counters = ["scannedDateCount", "completedQualifyingDateCount", "discoveryCount", "matrixLookupCount", "physicalAttemptCount", "retryCount", "elapsedMs", "waitingMs", "finished"];
equal(statistics?.required, counters, "metadata schema must include every counter and completion marker");
check(isDeepStrictEqual(new Set(Object.keys(statistics?.properties || {})), new Set(counters)), "statistics must not acquire payload fields");
check(statistics?.additionalProperties === false, "statistics must stay metadata-only");
for (const name of counters) {
  check(isDeepStrictEqual(statistics?.properties?.[name], name === "finished" ? {type: "boolean"} : {type: ["physicalAttemptCount", "retryCount"].includes(name) ? ["integer", "null"] : "integer", minimum: 0}), `statistics ${name} schema must preserve integer/unknown semantics`);
}

const responseContentTypePattern = contract?.components?.responses?.NexacroResponse?.headers?.["Content-Type"]?.schema?.pattern;
const responseContentType = new RegExp(responseContentTypePattern);
for (const value of ["text/xml; charset=UTF-8", "TEXT/XML ; CHARSET = utf-8"]) {
  check(responseContentType.test(value), `response Content-Type schema must accept ${value}`);
}
for (const value of ["text/xml", "text/html; charset=UTF-8", "text/xml; charset=UTF-8; vendor=x"]) {
  check(!responseContentType.test(value), `response Content-Type schema must reject ${value}`);
}

const requiredMatrixColumns = [
  "pricingGroupCode", "pricingGroupName", "m3", "m6", "m9", "y1", "y15a", "y2", "y25", "y3", "y5", "y7", "y10", "y15", "y20", "y30", "y50"
];
equal(contract?.components?.schemas?.MatrixRow?.required, requiredMatrixColumns, "matrix wire columns must remain complete and ordered");
check(contract?.components?.schemas?.KindRow?.additionalProperties?.type === "string", "kind rows must stay open to unknown source columns");
check(contract?.components?.schemas?.MatrixRow?.additionalProperties?.type === "string", "matrix rows must stay open to unknown source columns");
const yieldCellPattern = new RegExp(contract?.components?.schemas?.YieldCell?.pattern);
for (const value of ["2.500", "   2.500", " +.5", "-", ""]) {
  check(yieldCellPattern.test(value), `YieldCell must accept ${JSON.stringify(value)}`);
}
for (const value of ["2.500 ", " 2 .500", "\t2.500", "\u00a02.500", " -", "   ", "1e3", "NaN"]) {
  check(!yieldCellPattern.test(value), `YieldCell must reject ${JSON.stringify(value)}`);
}

const evidenceText = await readFile(new URL("../contracts/kisnet/cases.json", import.meta.url), "utf8");
let evidence = {};
try {
  evidence = JSON.parse(evidenceText);
} catch (error) {
  failures.push(`Evidence JSON: ${error.message}`);
}
const evidenceDocument = parseDocument(evidenceText, { prettyErrors: true, strict: true, uniqueKeys: true });
for (const error of evidenceDocument.errors) failures.push(`Evidence JSON keys: ${error.message}`);

equal(Object.keys(evidence), ["schemaVersion", "requestExample", "expectedTenors", "fixtures", "xmlCases", "expectations"], "evidence manifest must not become a second wire authority");
check(evidence.schemaVersion === 1, "evidence manifest schemaVersion must be 1");
check(!("initEndpoint" in (evidence.requestExample || {})) && !("matrixEndpoint" in (evidence.requestExample || {})), "evidence examples must not own endpoint paths");
check(!("xmlLimits" in evidence), "evidence manifest must not own parser or transport limits");

const fixtureEntries = Object.entries(evidence.fixtures || {});
const declaredFixtureFiles = fixtureEntries.map(([, file]) => file);
for (const [name, file] of fixtureEntries) {
  check(typeof file === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]*\.xml$/.test(file), `fixture ${name} must name one XML file in contracts/kisnet`);
}
check(new Set(declaredFixtureFiles).size === declaredFixtureFiles.length, "every XML fixture file must be declared exactly once");
const fixtureDirectoryEntries = await readdir(new URL("../contracts/kisnet/", import.meta.url), { withFileTypes: true });
const xmlEntries = fixtureDirectoryEntries.filter(({ name }) => name.endsWith(".xml"));
for (const entry of xmlEntries) check(entry.isFile(), `fixture ${entry.name} must be a regular file`);
equal(
  [...new Set(declaredFixtureFiles)].sort(),
  xmlEntries.map(({ name }) => name).sort(),
  "cases.json fixtures must declare every contracts/kisnet XML file exactly once"
);

for (const expected of expectedOperations) {
  const operation = contract?.paths?.[expected.path]?.post;
  const requestProjection = operation?.["x-ytm-nexacro-request"];
  const example = operation?.requestBody?.content?.["text/xml; charset=UTF-8"]?.example;
  check(
    example === serializeRequestExample(requestProjection, evidence.requestExample),
    `${expected.path} request example must be the exact serialization of its x-ytm-nexacro-request projection`
  );
}

for (const relativePath of ["../SPEC.md", "../packages/node/SPEC.md", "../packages/node/README.md"]) {
  const text = await readFile(new URL(relativePath, import.meta.url), "utf8");
  for (const forbidden of [
    "/rateInfo/ytmMatrixMobileInitList.do",
    "/rateInfo/ytmMatrixMobileList.do",
    "http://www.nexacroplatform.com/platform/dataset",
    "1,048,576"
  ]) {
    check(!text.includes(forbidden), `${relativePath} must link the OpenAPI authority instead of restating ${forbidden}`);
  }
}

for (const relativePath of ["../packages/node/src/client.js", "../packages/node/src/native.js", "../packages/node/src/native.cjs"]) {
  const text = await readFile(new URL(relativePath, import.meta.url), "utf8");
  for (const forbidden of [
    "https://kis-net.kr",
    "/rateInfo/",
    "nexacroplatform.com",
    "ds_search",
    "gds_tranInfo",
    "cboYtmSort",
    "text/xml"
  ]) {
    check(!text.includes(forbidden), `${relativePath} must remain a wire-ignorant Node adapter; found ${forbidden}`);
  }
}

const repositorySkill = await readFile(new URL("../skills/kisnet-ytm/SKILL.md", import.meta.url), "utf8");
const packagedSkill = await readFile(new URL("../packages/node/skills/kisnet-ytm/SKILL.md", import.meta.url), "utf8");
for (const skillPath of ["skills/kisnet-ytm", "packages/node/skills/kisnet-ytm"]) {
  const policy = parseDocument(await readFile(new URL(`../${skillPath}/agents/openai.yaml`, import.meta.url), "utf8"), { strict: true, uniqueKeys: true });
  for (const error of policy.errors) failures.push(`${skillPath} invocation policy: ${error.message}`);
  check(policy.toJS()?.policy?.allow_implicit_invocation === true, `${skillPath} must allow implicit invocation`);
}
const nodeReadme = await readFile(new URL("../packages/node/README.md", import.meta.url), "utf8");
const clientTypes = await readFile(new URL("../packages/node/src/client.d.ts", import.meta.url), "utf8");
check(!repositorySkill.includes("Python") && repositorySkill.includes("ytm matrix") && repositorySkill.includes("80` 회사채(사모)"), "the repository skill must cover the active Rust CLI and canonical kind 80");
check(packagedSkill.includes("`@sjunepark/ytm`") && !packagedSkill.includes("@sjunepark/ytm/toolset") && !packagedSkill.includes("ytm matrix") && !packagedSkill.includes("package-provided"), "the packaged Node skill must describe only the root client SDK without claiming a CLI");
check(!clientTypes.includes("ListYtmSortsResult"), "the root Node declarations must not retain the legacy sorts result alias");
for (const [label, example] of [
  ["repository skill", repositorySkill],
  ["packaged skill", packagedSkill],
  ["Node README", nodeReadme]
]) {
  check(example.includes("validation.ok") && example.includes("validation.input"), `${label} must use the current validation result contract`);
  check(!example.includes("validation.valid") && !example.includes("validation.normalizedInput"), `${label} must not use the retired validation result contract`);
}

for (const path of [
  "package/dist/cli.js",
  "cli.d.ts",
  "cli.mts",
  "cli.cts",
  "cli.d.mts",
  "cli.d.cts",
  "src/ytm-cli.js",
  "package/bin/ytm.js",
  "package/bin/sub/tool"
]) {
  check(isNodeCliArtifact(path), `the Node CLI artifact guard must reject ${path}`);
}
for (const path of ["dist/client.js", "src/client.js", "skills/kisnet-ytm/SKILL.md"]) {
  check(!isNodeCliArtifact(path), `the Node CLI artifact guard must allow ${path}`);
}

const nativeTargets = JSON.parse(await readFile(new URL("../native-targets.json", import.meta.url), "utf8"));
const nodePackage = JSON.parse(await readFile(new URL("../packages/node/package.json", import.meta.url), "utf8"));
check(nativeTargets.schemaVersion === 3, "native target manifest schemaVersion must be 3");
check(nativeTargets.supportClaim === "supported", "native targets must record the clean-install support decision");
check(Number.isInteger(nativeTargets.minimumNodeMajor) && nativeTargets.minimumNodeMajor > 0, "minimum Node major must be a positive integer");
check(nodePackage.engines?.node === `>=${nativeTargets.minimumNodeMajor}`, "Node package engine must match the canonical runtime policy");
check(nativeTargets.validationNodeMajors?.[0] === nativeTargets.minimumNodeMajor, "Node validation must begin with the minimum supported major");
check(nativeTargets.validationNodeMajors?.every((major) => Number.isInteger(major) && major >= nativeTargets.minimumNodeMajor), "Node validation majors must stay within the supported range");
equal(nativeTargets.linuxNativeBuild, {
  cargoZigbuildVersion: "0.23.0",
  cargoZigbuildArchives: {
    x86_64: {
      url: "https://github.com/rust-cross/cargo-zigbuild/releases/download/v0.23.0/cargo-zigbuild-x86_64-unknown-linux-gnu.tar.xz",
      sha256: "c636e4f72b6f40a40ddf0414c8c6056f78b87eea3be0edf01f08d65fa028a373"
    },
    aarch64: {
      url: "https://github.com/rust-cross/cargo-zigbuild/releases/download/v0.23.0/cargo-zigbuild-aarch64-unknown-linux-gnu.tar.xz",
      sha256: "5917d5416884cba0f23c2653016f7f2df2ec04e74eb6b259598fecc066f8c429"
    }
  },
  zigVersion: "0.14.1",
  glibcFloor: "2.28",
  zigArchives: {
    x86_64: {
      url: "https://ziglang.org/download/0.14.1/zig-x86_64-linux-0.14.1.tar.xz",
      sha256: "24aeeec8af16c381934a6cd7d95c807a8cb2cf7df9fa40d359aa884195c4716c"
    },
    aarch64: {
      url: "https://ziglang.org/download/0.14.1/zig-aarch64-linux-0.14.1.tar.xz",
      sha256: "f7a654acc967864f7a050ddacfaa778c7504a0eca8d2b678839c21eea47c992b"
    }
  }
}, "Linux native builds must pin cargo-zigbuild, Zig archives, and the glibc floor");
const expectedRustTargets = [
  "x86_64-unknown-linux-gnu",
  "aarch64-unknown-linux-gnu",
  "aarch64-apple-darwin",
  "x86_64-pc-windows-msvc"
];
equal(nativeTargets.targets?.map(({ rustTarget }) => rustTarget), expectedRustTargets, "native release target selection must stay explicit");
equal(nativeTargets.targets?.map(({ buildTarget }) => buildTarget), [
  "x86_64-unknown-linux-gnu.2.28",
  "aarch64-unknown-linux-gnu.2.28",
  "aarch64-apple-darwin",
  "x86_64-pc-windows-msvc"
], "native build targets must preserve the explicit Linux glibc floor");
equal(nativeTargets.targets?.map(({ runner }) => runner), [
  "blacksmith-2vcpu-ubuntu-2404",
  "blacksmith-2vcpu-ubuntu-2404-arm",
  "macos-15",
  "blacksmith-2vcpu-windows-2025"
], "native targets must use Blacksmith runners, and GitHub's runner for the macOS binary");
check(nativeTargets.rootPackage === "packages/node", "native packaging must name the active root package");
check(nativeTargets.nativePackageRoot === "packages/native", "native packaging must name the active native package root");
check(new Set(nativeTargets.targets?.map(({ packageName }) => packageName)).size === expectedRustTargets.length, "every native target must have a unique npm package");
check(new Set(nativeTargets.targets?.map(({ artifactFile }) => artifactFile)).size === expectedRustTargets.length, "every native target must have a unique artifact filename");
check(new Set(nativeTargets.targets?.map((target) => [target.npmPlatform, target.npmArch, target.libc || ""].join("-"))).size === expectedRustTargets.length, "every native target must have a unique runtime platform/architecture/libc key");
for (const target of nativeTargets.targets || []) {
  check(target.packageName?.startsWith("@sjunepark/ytm-"), `${target.rustTarget} must use the ytm npm scope`);
  check(target.artifactFile?.endsWith(".node"), `${target.rustTarget} must name a Node-API artifact`);
  let plan;
  try {
    plan = nativeBuildPlan(nativeTargets, target.rustTarget);
  } catch (error) {
    check(false, `${target.rustTarget} native build policy is invalid: ${error instanceof Error ? error.message : String(error)}`);
    continue;
  }
  check(plan.artifactTarget === target.rustTarget, `${target.rustTarget} native assembly must use its exact Cargo artifact target`);
  const expectedArtifactFileName = target.npmPlatform === "win32"
    ? "ytm_node.dll"
    : target.npmPlatform === "darwin"
      ? "libytm_node.dylib"
      : "libytm_node.so";
  check(plan.artifactFileName === expectedArtifactFileName, `${target.rustTarget} native build must expose its platform artifact filename`);
  check(
    target.npmPlatform === "linux" && target.libc === "glibc"
      ? plan.args[0] === "zigbuild" && plan.args[4] === target.buildTarget && target.buildTarget.endsWith(`.${nativeTargets.linuxNativeBuild.glibcFloor}`)
      : plan.args[0] === "build" && target.buildTarget === target.rustTarget,
    `${target.rustTarget} native build must use the declared target policy`
  );
}

// The Treasury source has its own, independent wire authority and evidence corpus.
const treasuryText = await readFile(new URL("../contracts/treasury/openapi.yaml", import.meta.url), "utf8");
const treasuryValidation = await new Validator().validate(treasuryText);
if (!treasuryValidation.valid) {
  const errors = typeof treasuryValidation.errors === "string" ? [treasuryValidation.errors] : treasuryValidation.errors;
  for (const error of errors || []) {
    failures.push(`Treasury OpenAPI 3.1 schema: ${error.instancePath || "/"} ${error.message || String(error)}`);
  }
}
const treasuryDocument = parseDocument(treasuryText, { prettyErrors: true, strict: true, uniqueKeys: true });
for (const error of treasuryDocument.errors) failures.push(`Treasury OpenAPI YAML: ${error.message}`);
const treasury = treasuryDocument.toJS();
const treasuryProfile = treasury?.["x-ytm-treasury-profile"];
equal(treasury?.servers, [{ url: "https://home.treasury.gov", description: "US Department of the Treasury resource center origin" }], "Treasury OpenAPI must allow exactly one source origin");
check(treasury?.["x-ytm-authority"]?.role === "sole-external-http-wire-authority", "Treasury OpenAPI must declare its wire-authority role");
equal(Object.keys(treasury?.paths || {}), [treasuryProfile?.request?.pathTemplate], "Treasury OpenAPI must expose exactly the profile path");
equal(Object.keys(treasury?.paths?.[treasuryProfile?.request?.pathTemplate] || {}), ["get"], "Treasury path must expose GET only");
check(treasury?.paths?.[treasuryProfile?.request?.pathTemplate]?.get?.operationId === "treasuryYieldCurve", "Treasury operationId must be treasuryYieldCurve");
const treasuryTenors = treasuryProfile?.tenors || [];
check(treasuryTenors.length > 0, "Treasury profile must declare tenor labels");
check(new Set(treasuryTenors.map(({ label }) => label)).size === treasuryTenors.length, "Treasury tenor labels must be unique");
check(treasuryTenors.every((tenor, index) => index === 0 || tenor.months > treasuryTenors[index - 1].months), "Treasury tenors must be in ascending maturity order");
check(
  treasuryProfile?.request?.example === `${treasury?.servers?.[0]?.url}${treasuryProfile?.request?.pathTemplate.replace("{year}", "2025")}?${treasuryProfile?.request?.query.replaceAll("{year}", "2025")}`,
  "Treasury request example must instantiate the path and query templates"
);
const treasuryCases = JSON.parse(await readFile(new URL("../contracts/treasury/cases.json", import.meta.url), "utf8"));
const knownTreasuryTenors = new Set(treasuryTenors.map(({ tenor }) => tenor));
const referencedCsv = new Set();
for (const parseCase of treasuryCases?.parseCases || []) {
  check(/^[A-Za-z0-9][A-Za-z0-9._-]*\.csv$/.test(parseCase.fixture), `Treasury case ${parseCase.name} must name one CSV file`);
  check(!referencedCsv.has(parseCase.fixture), `Treasury fixture ${parseCase.fixture} must be referenced once`);
  referencedCsv.add(parseCase.fixture);
  check(["ok", "source_format_error"].includes(parseCase.outcome), `Treasury case ${parseCase.name} has an unknown outcome`);
  for (const tenor of parseCase.tenors || []) check(knownTreasuryTenors.has(tenor), `Treasury case ${parseCase.name} uses unknown tenor ${tenor}`);
}
const treasuryCsvFiles = (await readdir(new URL("../contracts/treasury/", import.meta.url), { withFileTypes: true }))
  .filter((entry) => entry.isFile() && entry.name.endsWith(".csv"))
  .map((entry) => entry.name)
  .sort();
equal(treasuryCsvFiles, [...referencedCsv].sort(), "Treasury cases.json must declare every contracts/treasury CSV file exactly once");

if (failures.length > 0) {
  console.error(failures.map((failure) => `- ${failure}`).join("\n"));
  process.exit(1);
}
console.log("wire authorities, evidence boundaries, and native target selection are valid");

function serializeRequestExample(request, requestExample) {
  if (!request?.search?.orderedColumns || !request?.transaction?.orderedColumns) return undefined;
  const projectedValues = {
    baseDateCompact: requestExample?.baseDateCompact,
    sourceKindCode: requestExample?.kind?.code
  };
  const datasets = [
    [request.search.dataset, request.search.orderedColumns],
    [request.transaction.dataset, request.transaction.orderedColumns]
  ];
  const lines = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<Root xmlns="http://www.nexacroplatform.com/platform/dataset">',
    '  <Parameters/>'
  ];
  for (const [dataset, columns] of datasets) {
    lines.push(`  <Dataset id="${escapeXml(dataset)}">`, "    <ColumnInfo>");
    for (const column of columns) {
      lines.push(`      <Column id="${escapeXml(column.id)}" type="${escapeXml(column.type)}" size="${escapeXml(column.size)}"/>`);
    }
    lines.push("    </ColumnInfo>", "    <Rows><Row>");
    for (const column of columns) {
      const value = Object.hasOwn(column, "value") ? column.value : projectedValues[column.valueFrom];
      lines.push(`      <Col id="${escapeXml(column.id)}">${escapeXml(value)}</Col>`);
    }
    lines.push("    </Row></Rows>", "  </Dataset>");
  }
  lines.push("</Root>");
  return lines.join("\n");
}

function escapeXml(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}
