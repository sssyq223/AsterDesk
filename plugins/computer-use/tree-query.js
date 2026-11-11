"use strict";

function filterElements(elements, query) {
  if (!Array.isArray(elements)) return [];
  const q = String(query || "").trim().toLowerCase();
  if (!q) return elements;
  return elements.filter(el => el &&
    `${el.role || ""} ${el.label || ""} ${el.value || ""} ${el.name || ""}`.toLowerCase().includes(q));
}

// A small result budget must not prevent traversal to later matching rows.
function queryBudget(args) {
  const requested = Number(args.max_tree_nodes);
  const limit = Number.isFinite(requested) && requested > 0 ? Math.floor(requested) || 1 : 400;
  return { limit, scanNodes: Math.max(400, limit), scanDepth: Number(args.max_tree_depth) || 20 };
}

function queryView(source, query, limit) {
  const matches = filterElements(source.elements, query);
  const elements = matches.slice(0, limit);
  const omitted = matches.length - elements.length;
  const complete = source.complete === true;
  const hint = complete ? "" : "Search incomplete; zero matches does not prove absence. Increase max_tree_nodes/max_tree_depth with refresh=true to search further.";
  const summary = [complete ? (matches.length ? "query search complete" : "query search complete: no matches") : hint,
    omitted ? `${omitted} matching rows omitted; increase max_tree_nodes to show more.` : ""].filter(Boolean).join("\n");
  return { elements, summary, fields: {
    query_complete: complete, query_match_count: matches.length, query_returned_count: elements.length,
    query_output_truncated: omitted > 0, query_scan_max_nodes: source.maxNodes,
    query_scan_max_depth: source.maxDepth, ...(hint ? { query_hint: hint } : {}),
  } };
}

module.exports = { filterElements, queryBudget, queryView };
