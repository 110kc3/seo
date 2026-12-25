import { createFinding } from './findings.mjs';
import { isObject, jsonByteLength } from './json.mjs';
import { cleanText } from './text.mjs';
import { inspectUsability } from './usability.mjs';

const NAME_FORMAT = /^[A-Za-z0-9_.-]{1,128}$/;
const PORTABLE_NAME_FORMAT = /^[A-Za-z0-9_-]{1,64}$/;
const MAX_EXAMPLES = 5;

const hasName = (tool) => typeof tool?.name === 'string' && tool.name.length > 0;
const hasDescription = (tool) => typeof tool?.description === 'string' && tool.description.trim().length > 0;
const hasAnnotations = (tool) => isObject(tool?.annotations) && Object.keys(tool.annotations).length > 0;
const hasValidProperties = ({ properties }) => properties === undefined || isObject(properties);
const hasObjectSchema = (tool) =>
  isObject(tool?.inputSchema) && tool.inputSchema.type === 'object' && hasValidProperties(tool.inputSchema);

function describeExamples(labels, clean) {
  const examples = labels.slice(0, MAX_EXAMPLES).map((label) => clean(label, 50)).join(', ');
  return labels.length > MAX_EXAMPLES ? `${labels.length} tools: ${examples}, …` : examples;
}

function duplicateNames(tools) {
  const seen = new Set();
  const duplicates = new Set();
  for (const { name } of tools.filter(hasName)) (seen.has(name) ? duplicates : seen).add(name);
  return [...duplicates];
}

export function inspectTools(tools, clean = cleanText) {
  if (tools.length === 0) return [createFinding('tools-empty')];
  const labelled = tools.map((tool, index) => ({ tool, label: hasName(tool) ? tool.name : `tool ${index + 1}` }));
  const labelsWhere = (isFaulty) => labelled.filter(({ tool }) => isFaulty(tool)).map(({ label }) => label);
  const groups = {
    'tool-name-missing': labelsWhere((tool) => !hasName(tool)),
    'tool-name-duplicate': duplicateNames(tools),
    'tool-name-format': labelsWhere((tool) => hasName(tool) && !NAME_FORMAT.test(tool.name)),
    'tool-name-portability': labelsWhere((tool) => hasName(tool) && NAME_FORMAT.test(tool.name) && !PORTABLE_NAME_FORMAT.test(tool.name)),
    'tool-annotations-missing': labelsWhere((tool) => !hasAnnotations(tool)),
    'tool-description-missing': labelsWhere((tool) => !hasDescription(tool)),
    'tool-schema-invalid': labelsWhere((tool) => !hasObjectSchema(tool)),
  };
  const faults = Object.entries(groups)
    .filter(([, labels]) => labels.length > 0)
    .map(([id, labels]) => createFinding(id, describeExamples(labels, clean)));
  return [...faults, ...inspectUsability(tools, clean)];
}

function toolsWithNewNames(candidates, tools) {
  const knownNames = new Set(tools.filter(hasName).map(({ name }) => name));
  return candidates.filter((tool) => hasName(tool) && !knownNames.has(tool.name));
}

const describeStop = (pagesRead, tools, bytes) => `pages read: ${pagesRead}, tools: ${tools.length}, bytes: ${bytes}`;

function limitReached(pagesRead, tools, bytes, limits) {
  if (pagesRead >= limits.toolPages) return 'tool-pages';
  if (tools.length >= limits.toolCount) return 'tool-count';
  return bytes >= limits.toolBytes ? 'tool-bytes' : undefined;
}

export async function listTools(requestPage, limits) {
  let tools = [];
  let bytes = 0;
  const seenCursors = new Set();
  let cursor;
  let page = 0;
  let limit = limitReached(page, tools, bytes, limits);
  while (!limit) {
    const outcome = await requestPage(cursor === undefined ? {} : { cursor });
    const result = outcome.message?.result;
    if (!Array.isArray(result?.tools)) return { tools, findings: [], pagesRead: page, failedOutcome: outcome };
    cursor = result.nextCursor;
    if (seenCursors.has(cursor)) {
      return { tools: tools.concat(toolsWithNewNames(result.tools, tools)), findings: [createFinding('cursor-repeated')] };
    }
    tools = tools.concat(result.tools);
    if (cursor === undefined || cursor === null) return { tools, findings: [] };
    seenCursors.add(cursor);
    bytes += jsonByteLength(result.tools);
    page++;
    limit = limitReached(page, tools, bytes, limits);
  }
  return { tools, isTruncated: true, findings: [createFinding('tools-truncated', describeStop(page, tools, bytes), limit)] };
}
