const FIELDS = ['title', 'description', 'pubDate', 'link', 'georss:point'];
const invalidEntity = /&(?!amp;|lt;|gt;|quot;|apos;|#\d+;|#x[\da-fA-F]+;)/;
type RssItem = Record<string, string>;

/** Read direct item fields from RSS 2.0. Accept escaped text, CDATA and
 * namespaced extensions. Reject incomplete documents and never expand a DTD. */
export function rssItems(text: string): RssItem[] | undefined {
  const token = /<!--[^]*?-->|<\?[^]*?\?>|<!\[CDATA\[([^]*?)\]\]>|<\/([\w:.-]+)\s*>|<([\w:.-]+)(?:\s+[\w:.-]+\s*=\s*(?:"[^"<]*"|'[^'<]*'))*\s*(\/?)>|([^<]+)/gy;
  const stack: string[] = [], items: RssItem[] = [];
  let hasRoot = false, hasChannel = false;
  let item: RssItem | undefined, field: string | undefined;
  while (token.lastIndex < text.length) {
    const match = token.exec(text);
    if (!match) return;
    const [raw, cdata, end, start, empty, content] = match;
    if (start) {
      if (invalidEntity.test(raw!)) return;
      if (!stack.length) {
        if (hasRoot || start !== 'rss') return;
        hasRoot = true;
      }
      if (stack.length === 1 && start === 'channel') {
        if (hasChannel) return;
        hasChannel = true;
      }
      if (stack.length === 2 && stack[1] === 'channel' && start === 'item') item = {};
      if (stack.length === 3 && item && FIELDS.includes(start) && !empty) {
        field = start;
        item[field] = '';
      }
      if (!empty) stack.push(start);
      else if (stack.length === 2 && start === 'item') item = undefined;
    } else if (end) {
      if (stack.pop() !== end) return;
      if (stack.length === 3) field = undefined;
      if (stack.length === 2 && item && end === 'item') {
        items.push(item);
        item = undefined;
      }
    } else if (content !== undefined || cdata !== undefined) {
      if (!stack.length && (cdata !== undefined || content?.trim())) return;
      if (content && (invalidEntity.test(content) || content.includes(']]>'))) return;
      // E.g. author and dc:creator are outside the direct field path.
      if (item && field && stack.length === 4) item[field] += cdata ?? content ?? '';
    } else if (raw?.startsWith('<?') && stack.length) {
      return;
    }
  }
  if (hasChannel && stack.length === 0) return items;
}
