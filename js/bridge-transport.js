// Calls a node's shared read action through the runtime's own action bridge client, the
// same mechanism the runtime uses when a peer network reads its site's data: the node's
// bridge page loads in a hidden frame on the node's origin and answers over a
// MessageChannel. No popup fallback: a node that does not answer is reported as such.
import { ActionBridgeClient } from "../runtime/action-transport.js";

/**
 * Reads list_opportunities from a node.
 */
export class BridgeTransport {
  /**
   * Fetch the node's public manifest, connect to its bridge and run the read.
   *
   * :param base: The node's site base, such as http://127.0.0.1:8092.
   * :param args: The arguments, exactly as shown on the consent dialog and the receipt.
   * :param signal: Aborts the call when the per-node timeout fires.
   * :return: The action's result.
   */
  static async list(base, args, signal) {
    const response = await fetch(`${base}/agent-manifest.json`, { credentials: "omit", cache: "no-cache", signal });
    if (!response.ok) throw new Error(`manifest HTTP ${response.status}`);
    const manifest = await response.json();
    const bridgePath = manifest?.actions?.bridge;
    if (typeof bridgePath !== "string") throw new Error("node shares no action bridge");
    const bridgeUrl = new URL(bridgePath, `${base}/`);
    if (bridgeUrl.origin !== new URL(base).origin) throw new Error("bridge on another origin");
    const client = new BridgeClient(bridgeUrl.href, String(manifest.brand || ""));
    const stop = () => client.dispose();
    signal?.addEventListener("abort", stop, { once: true });
    try {
      await client.connect(false, signal);
      const catalog = await client.request("catalog");
      if (!Array.isArray(catalog) || !catalog.some((a) => a?.name === "list_opportunities" && a?.effect === "read")) {
        throw new Error("node does not share list_opportunities");
      }
      const requestId = `compass-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
      return await client.request("execute", { name: "list_opportunities", args, requestId });
    } finally {
      signal?.removeEventListener("abort", stop);
      client.dispose();
    }
  }
}

/**
 * The runtime's client, unchanged, with the hidden frame made non-focusable.
 */
class BridgeClient extends ActionBridgeClient {
  async connect(popup, signal) {
    if (popup) throw new Error("Compass never opens a node's window.");
    const pending = super.connect(false, signal);
    if (this.frame) this.frame.tabIndex = -1;
    return pending;
  }
}
