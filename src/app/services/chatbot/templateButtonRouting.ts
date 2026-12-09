import { createHash } from 'node:crypto';

export const isTemplateNode = (node: any) =>
  ['whatsApp-template', '@whatsapp/send-template-message'].includes(node?.data?.key);

export const templateReplyPrefix = 'chatbot-template:';
export const edgeHandle = (edge: any): string | undefined =>
  edge.sourceHandle ?? edge.data?.sourceHandle ?? edge.data?.buttonId ?? edge.data?.button_id;
export const isDefaultHandle = (handle: unknown) => handle == null || ['', 'out', 'default'].includes(String(handle));

export function templateReplyPayload(node: any, handle: string) {
  return templateReplyPrefix + createHash('sha256')
    .update(JSON.stringify([node.id, node.data?.attributes?.template_id, handle])).digest('hex');
}

/** Button indexes refer to the full approved BUTTONS array, including URL/phone buttons. */
export function templateButtonPayloads(node: any, edges: any[]): Record<string, string> {
  const attributes = node.data?.attributes || {};
  const declared = attributes.buttons ?? node.data?.buttons ?? [];
  const components = attributes.components || [];
  const approvedButtons = components.find((part: any) => String(part.type).toUpperCase() === 'BUTTONS')?.buttons || [];
  const payloads: Record<string, string> = {};
  const usedHandles = new Set<string>();
  for (const edge of edges.filter(edge => edge.source === node.id)) {
    const handle = edgeHandle(edge);
    if (isDefaultHandle(handle)) continue;
    if (typeof handle !== 'string' || usedHandles.has(handle)) throw new Error('Each template button must have exactly one outgoing edge');
    usedHandles.add(handle);
    const matching = Array.isArray(declared) ? declared.map((button: any, position: number) => ({ button, position }))
      .filter(({ button }: any) => (button.id ?? button.reply?.id) === handle) : [];
    if (matching.length > 1) throw new Error('Template button IDs must be unique');
    const match = matching[0];
    const index = match ? Number(match.button.index ?? match.position) : /^qr_\d+$/.test(handle) ? Number(handle.slice(3)) : NaN;
    if (!Number.isInteger(index) || index < 0 || index > 9) throw new Error('Template button edge needs a declared button index or qr_<index> handle');
    const type = match?.button.type ?? approvedButtons[index]?.type;
    if (type && String(type).toUpperCase() !== 'QUICK_REPLY') throw new Error('Only quick-reply template buttons can connect to chatbot nodes');
    if (Object.prototype.hasOwnProperty.call(payloads, String(index))) throw new Error('Multiple edges refer to the same template button');
    const payload = templateReplyPayload(node, handle);
    if (payload.length > 128) throw new Error('Template button identifiers are too long');
    payloads[String(index)] = payload;
  }
  return payloads;
}

/** Namespaced payloads cannot accidentally select a similarly labelled button on another node. */
export function resolveTemplateButtonEdge(bot: any, payload: string) {
  const nodes = new Map<string, any>((bot.nodes || []).map((node: any) => [node.id, node]));
  const matches = (bot.edges || []).filter((edge: any) => {
    const source = nodes.get(edge.source), handle = edgeHandle(edge);
    return isTemplateNode(source) && nodes.has(edge.target) && typeof handle === 'string' &&
      !isDefaultHandle(handle) && templateReplyPayload(source, handle) === payload;
  });
  return matches.length === 1 ? matches[0] : undefined;
}
