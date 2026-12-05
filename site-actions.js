// Registers Compass's actions with the agent runtime. agent-manifest.json loads this module
// through "actions.module"; the names in "actions.agentTools" become website_* tools.
// Both are reads over calls the page's own code already found and checked. Neither can see
// the visitor's profile or the page's verdicts.
import { App } from "./js/app.js";

/**
 * Register the page's two reads.
 *
 * :param actions: The runtime registry facade with a register(definition) method.
 */
export function registerActions(actions) {
  actions.register({
    name: "get_found_calls",
    description: "Read the call the visitor selected on this page (or the call with this id), with every field its node published: eligibility rules as published, deadline, documents, how to apply, source_url, last_verified, the node that published it and its network_url. Also lists the other calls found. Public data only. Changes nothing. Call it first in every turn about a call.",
    effect: "read",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        id: {
          type: "string",
          minLength: 1,
          maxLength: 80,
          description: "Optional call id, such as DC13 or RESILIOUS-DC13, when the visitor names another call.",
        },
      },
    },
    execute: async (args) => App.page.getFoundCalls(args || {}),
  });
  actions.register({
    name: "search_found_calls",
    description: "Search the calls found by this page's network search by topic keywords, such as \"internet governance, acoustics\". Returns public call data with source_url and deadline. Changes nothing.",
    effect: "read",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        topic: { type: "string", minLength: 1, maxLength: 160, description: "Topic keywords; separate topics with commas." },
        limit: { type: "integer", minimum: 1, maximum: 25, description: "Most calls to return, default 10." },
      },
    },
    execute: async (args) => App.page.searchFoundCalls(args || {}),
  });
}
